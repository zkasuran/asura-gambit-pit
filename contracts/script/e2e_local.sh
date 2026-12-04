#!/usr/bin/env bash
# End-to-end proof on a local Anvil chain: deploy, add puzzles, solve as an Agent ID
# holder, refuse a non-holder, and read the on-chain record back. Real transactions.
set -euo pipefail

RPC=http://127.0.0.1:8545
HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE"

# Canonical public Anvil dev keys (throwaway, zero value, universally known).
DEPLOYER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
HOLDER_KEY=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
HOLDER=0x70997970C51812dc3A010C7d01b50e0d17dc79C8
STRANGER_KEY=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a
STRANGER=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC

anvil > /tmp/anvil-chess.log 2>&1 &
ANVIL_PID=$!
trap 'kill $ANVIL_PID 2>/dev/null || true' EXIT
sleep 2

forge build >/dev/null 2>&1
deployed() { grep -oE 'Deployed to: 0x[0-9a-fA-F]{40}' | awk '{print $3}' | tail -1; }

echo "== deploy"
# MockAgentId stands in for the Agent ID ERC-721 locally (no real Agent ID on a dev chain).
AID=$(forge create test/MockAgentId.sol:MockAgentId --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" --broadcast 2>&1 | deployed)
VER=$(forge create src/MateVerifierV1.sol:MateVerifierV1 --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" --broadcast 2>&1 | deployed)
LAD=$(forge create src/AgentChessLadder.sol:AgentChessLadder --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" --broadcast --constructor-args "$AID" "$VER" 2>&1 | deployed)
echo "AgentId(mock)=$AID"
echo "Verifier=$VER"
echo "Ladder=$LAD"

echo "== give the holder an Agent ID, leave the stranger without one"
cast send "$AID" "mint(address)" "$HOLDER" --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" >/dev/null

echo "== load curated puzzles on-chain"
N=$(jq length script/puzzles.json)
for i in $(seq 0 $((N-1))); do
  B0=$(jq -r ".[$i].b0" script/puzzles.json)
  B1=$(jq -r ".[$i].b1" script/puzzles.json)
  W=$(jq -r ".[$i].whiteToMove" script/puzzles.json)
  cast send "$LAD" "addPuzzle(bytes32,bytes32,bool)" "$B0" "$B1" "$W" --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" >/dev/null
done
echo "puzzles on-chain: $(cast call "$LAD" 'puzzleCount()(uint256)' --rpc-url "$RPC")"

echo "== stranger (no Agent ID) tries to solve puzzle 1 -> must revert"
F=$(jq -r '.[0].solFrom' script/puzzles.json); T=$(jq -r '.[0].solTo' script/puzzles.json); P=$(jq -r '.[0].solPromo' script/puzzles.json)
if cast send "$LAD" "solve(uint256,uint8,uint8,uint8)" 1 "$F" "$T" "$P" --rpc-url "$RPC" --private-key "$STRANGER_KEY" >/dev/null 2>&1; then
  echo "FAIL: stranger was allowed to solve"; exit 1
else
  echo "OK: stranger refused (no Agent ID)"
fi

echo "== holder solves every puzzle"
for i in $(seq 0 $((N-1))); do
  id=$((i+1))
  F=$(jq -r ".[$i].solFrom" script/puzzles.json); T=$(jq -r ".[$i].solTo" script/puzzles.json); P=$(jq -r ".[$i].solPromo" script/puzzles.json)
  GAS=$(cast send "$LAD" "solve(uint256,uint8,uint8,uint8)" "$id" "$F" "$T" "$P" --rpc-url "$RPC" --private-key "$HOLDER_KEY" 2>&1 | grep -iE '^gasUsed' | grep -oE '[0-9]+' | head -1)
  echo "  puzzle $id solved, gasUsed=$GAS"
done

echo "== holder tries puzzle 1 again -> must revert (already solved)"
F=$(jq -r '.[0].solFrom' script/puzzles.json); T=$(jq -r '.[0].solTo' script/puzzles.json); P=$(jq -r '.[0].solPromo' script/puzzles.json)
if cast send "$LAD" "solve(uint256,uint8,uint8,uint8)" 1 "$F" "$T" "$P" --rpc-url "$RPC" --private-key "$HOLDER_KEY" >/dev/null 2>&1; then
  echo "FAIL: repeat solve allowed"; exit 1
else
  echo "OK: repeat refused"
fi

echo "== on-chain record for the holder"
REC=$(cast call "$LAD" "records(address)(uint64,uint64,uint64,uint64)" "$HOLDER" --rpc-url "$RPC")
echo "  records(holder) solved/streak/best/last = $REC"
echo "== puzzle 1 distinct solvers"
cast call "$LAD" "getPuzzle(uint256)(bytes32,bytes32,bool,uint256)" 1 --rpc-url "$RPC" | tail -1 | sed 's/^/  solvers = /'

echo "E2E OK"
