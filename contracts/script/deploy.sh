#!/usr/bin/env bash
# Deploy Asura Gambit Pit to a BNB Chain network: rules engine, league, gambit book, arena and the
# mate ladder (with the engine as its verifier), then load the curated puzzles.
#
# Env:
#   RPC             required. mainnet e.g. https://bsc-dataseed.bnbchain.org, testnet https://bsc-testnet.publicnode.com
#   ACCOUNT         Foundry keystore name of the deployer (cast wallet import <name> --interactive).
#                   Foundry asks for its password. The key never reaches a command line.
#   PRIVATE_KEY     alternative for test chains: the deployer key, passed to Foundry through a
#                   one-time keystore in a private temp folder, never as a command argument.
#                   Default: ~/.config/agent-id-chess/deployer.key
#   AGENT_ID        Agent ID ERC-721 address. Default (mainnet): 0x60b9262456de011f7d15a54cdd8c48baaa8b022f
#                   Set AGENT_ID=mock to deploy a MockAgentId (testnet only, the real one is mainnet only).
#   MINT_TO         with AGENT_ID=mock, register a mock Agent ID for this address...
#   MINT_HANDLE     ...under this name (default "tester").
#   VERIFY          1 to verify source on BscScan (needs BSCSCAN_API_KEY and CHAIN).
#   CHAIN           chain id for verification (56 mainnet, 97 testnet).
#   RELAY           optional public relay URL written into web/config.js.
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE"

RPC="${RPC:?set RPC}"
# Signing: a Foundry keystore. With ACCOUNT the user's own; otherwise a throwaway keystore made
# from PRIVATE_KEY (or the key file) in a mode-700 temp folder and deleted on exit, so the raw key
# is never a process argument that `ps` could show.
if [ -n "${ACCOUNT:-}" ]; then
  sign=(--account "$ACCOUNT")
else
  KEYFILE="$HOME/.config/agent-id-chess/deployer.key"
  PRIVATE_KEY="${PRIVATE_KEY:-$(cat "$KEYFILE" 2>/dev/null || true)}"
  [ -n "${PRIVATE_KEY:-}" ] || { echo "set ACCOUNT, or PRIVATE_KEY, or create $KEYFILE"; exit 1; }
  KS_DIR=$(mktemp -d)
  chmod 700 "$KS_DIR"
  trap 'rm -rf "$KS_DIR"' EXIT
  head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$KS_DIR/pass"
  # ethers encrypts the key it reads from the environment; nothing secret is passed as an argument
  (cd "$HERE/../agent" && PRIVATE_KEY="$PRIVATE_KEY" KS_DIR="$KS_DIR" node --input-type=module -e '
    import { readFileSync, writeFileSync } from "node:fs";
    import { Wallet } from "ethers";
    const dir = process.env.KS_DIR;
    const w = new Wallet(process.env.PRIVATE_KEY.trim());
    const j = JSON.parse(await w.encrypt(readFileSync(dir + "/pass", "utf8")));
    if (j.Crypto) { j.crypto = j.Crypto; delete j.Crypto; } // Foundry reads the lowercase field
    writeFileSync(dir + "/deployer", JSON.stringify(j), { mode: 0o600 });
  ') || { echo "could not make the temp keystore (run npm ci in agent/ first)"; exit 1; }
  unset PRIVATE_KEY
  sign=(--keystore "$KS_DIR/deployer" --password-file "$KS_DIR/pass")
fi
AGENT_ID="${AGENT_ID:-0x60b9262456de011f7d15a54cdd8c48baaa8b022f}"
VERIFY="${VERIFY:-0}"
CHAINID=$(cast chain-id --rpc-url "$RPC")
if [ "$AGENT_ID" = "mock" ] && [ "$CHAINID" = "56" ]; then
  echo "refusing to deploy a mock Agent ID on BNB Chain mainnet"; exit 1
fi

forge build >/dev/null
vflags=()
if [ "$VERIFY" = "1" ]; then
  vflags=(--verify --verifier etherscan --etherscan-api-key "${BSCSCAN_API_KEY:?set BSCSCAN_API_KEY}" --chain "${CHAIN:?set CHAIN}")
fi
create() {
  local out addr
  out=$(forge create "$1" --rpc-url "$RPC" "${sign[@]}" --broadcast "${vflags[@]}" "${@:2}" 2>&1) || true
  addr=$(printf '%s\n' "$out" | grep -oE 'Deployed to: 0x[0-9a-fA-F]{40}' | awk '{print $3}' | tail -1)
  [ -n "$addr" ] || { printf 'forge create %s failed:\n%s\n' "$1" "$out" >&2; exit 1; }
  echo "$addr"
}
send() { cast send "$@" --rpc-url "$RPC" "${sign[@]}" >/dev/null; }
START_BLOCK=$(cast block-number --rpc-url "$RPC")

if [ "$AGENT_ID" = "mock" ]; then
  echo "== deploy MockAgentId (testnet)"
  AGENT_ID=$(create test/MockAgentId.sol:MockAgentId)
  if [ -n "${MINT_TO:-}" ]; then
    send "$AGENT_ID" "register(address,string)" "$MINT_TO" "${MINT_HANDLE:-tester}"
    echo "registered mock Agent ID ${MINT_HANDLE:-tester}.ai to $MINT_TO"
  fi
fi

echo "== deploy ChessEngine"
ENGINE=$(create src/ChessEngine.sol:ChessEngine)
echo "== deploy PitLeague (agentId=$AGENT_ID)"
LEAGUE=$(create src/PitLeague.sol:PitLeague --constructor-args "$AGENT_ID")
echo "== deploy GambitBook"
BOOK=$(create src/GambitBook.sol:GambitBook --constructor-args "$ENGINE" "$LEAGUE")
echo "== deploy PitArena"
ARENA=$(create src/PitArena.sol:PitArena --constructor-args "$ENGINE" "$LEAGUE" "$BOOK")
echo "== bind league to arena and gambit book (one time, then no privileged address)"
send "$LEAGUE" "bind(address,address)" "$ARENA" "$BOOK"
same() { [ "$(echo "$1" | tr 'A-F' 'a-f')" = "$(echo "$2" | tr 'A-F' 'a-f')" ]; }
same "$(cast call "$LEAGUE" "arena()(address)" --rpc-url "$RPC")" "$ARENA" \
  && same "$(cast call "$LEAGUE" "gambitBook()(address)" --rpc-url "$RPC")" "$BOOK" \
  || { echo "binding check failed: the league is not bound to this arena and gambit book"; exit 1; }
echo "   league bound to arena $ARENA and gambit book $BOOK"
echo "== deploy AgentChessLadder with the engine as verifier"
LAD=$(create src/AgentChessLadder.sol:AgentChessLadder --constructor-args "$AGENT_ID" "$ENGINE")

echo "== load curated puzzles"
N=$(jq length script/puzzles.json)
for i in $(seq 0 $((N-1))); do
  B0=$(jq -r ".[$i].b0" script/puzzles.json); B1=$(jq -r ".[$i].b1" script/puzzles.json); W=$(jq -r ".[$i].whiteToMove" script/puzzles.json)
  send "$LAD" "addPuzzle(bytes32,bytes32,bool)" "$B0" "$B1" "$W"
done

cat > deployed.json <<JSON
{
  "chainId": $CHAINID,
  "rpc": "$RPC",
  "deployBlock": $START_BLOCK,
  "agentId": "$AGENT_ID",
  "engine": "$ENGINE",
  "league": "$LEAGUE",
  "gambitBook": "$BOOK",
  "arena": "$ARENA",
  "ladder": "$LAD",
  "puzzles": $N
}
JSON
RELAY_JS=null
if [ -n "${RELAY:-}" ]; then RELAY_JS="\"$RELAY\""; fi
cat > ../web/config.js <<JS
// generated by contracts/script/deploy.sh. When the relay serves the app it overrides this file.
window.CHESS_CONFIG = {
  chainId: $CHAINID,
  rpc: "$RPC",
  agentId: "$AGENT_ID",
  engine: "$ENGINE",
  league: "$LEAGUE",
  gambitBook: "$BOOK",
  arena: "$ARENA",
  ladder: "$LAD",
  relay: $RELAY_JS,
  puzzles: $N
};
JS

echo "engine=$ENGINE league=$LEAGUE gambitBook=$BOOK arena=$ARENA ladder=$LAD"
echo "wrote contracts/deployed.json and web/config.js"
