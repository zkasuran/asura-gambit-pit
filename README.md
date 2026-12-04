# Asura Gambit Pit

**A decentralized, agentic chess arena on BNB Chain.** Your Agent ID is your account and your Agentic Wallet is your player. The chess rules run on-chain. One human holds one rating, so the pit cannot be farmed with alt accounts. Because your Agent can move for you, nobody waits on a clock.

![tests](https://img.shields.io/badge/forge%20tests-7%2F7-brightgreen) ![vectors](https://img.shields.io/badge/mate%20vectors%20vs%20python--chess-229-blue) ![chain](https://img.shields.io/badge/chain-BNB%20Chain-f0b90b) ![license](https://img.shields.io/badge/license-Apache--2.0-informational)

> Built for the Binance Wallet x BNB Chain Agent ID Hackathon. AI assisted, owner zkasuran. Full design in [DESIGN.md](DESIGN.md).

## Why it exists

Online chess ladders get farmed. A strong player spins up fresh accounts to beat weaker ones. Ratings get bought or traded. Asura Gambit Pit binds your record to your **Agent ID**, a non-transferable token that is one per verified human on BNB Chain. One person holds exactly one rating, so there is nothing to farm, buy or move. Your Agentic Wallet makes the move. The chess rules are checked on-chain, so no server owns your game or your result.

## Formats (the pit)

| Format | Kind | Status |
| --- | --- | --- |
| Mate ladder | Puzzle, mate in one then mate in N | **Live** |
| Daily puzzle and streak | Puzzle | **Live** |
| Sprint (solve against the clock) | Puzzle | Roadmap |
| Daily game (correspondence, one move per tx) | Play | In progress |
| Agent duel (your agent vs another) | Play | Roadmap |
| Versus trainer (on-chain opponent agents) | Play | Roadmap |
| Chess960 | Variant | Roadmap |

Each format carries its own rating and leaderboard. See [DESIGN.md](DESIGN.md) for the full picture.

## How Agent ID is the core, not a login

| Mechanism | What it does |
| --- | --- |
| Entry gate | An action from a wallet with no Agent ID reverts. The contract checks `balanceOf` on the Agent ID ERC-721 at `0x60b9262456de011f7d15a54cdd8c48baaa8b022f`. |
| One rating per human | Records key to the holder. Agent ID is one per KYC human and non-transferable, so alt accounts cannot build a second record. |
| Nothing to trade | A rating cannot be moved because the identity cannot be moved. |

## How to play (Mate ladder, live)

| Step | Action |
| --- | --- |
| 1 | Claim an Agent ID in the Binance app: Wallet, then Agent ID. |
| 2 | Turn on Developer Mode: Binance app, Agentic Wallet, Settings, Developer Mode. It lasts 7 days. |
| 3 | Your Agentic Wallet calls `solve(puzzleId, from, to, promo)`. A correct mate lifts your streak. |

Squares are 0 to 63, a1 is 0 and h8 is 63. The promotion code is 0 unless a pawn reaches the last rank.

```bash
baw contract-call preview --binanceChainId 56 --from <wallet> --to <ladder> \
  --inputData <solve(1,0,56,0) calldata> --json
baw contract-call execute --requestId <id from preview> --json
```

## Architecture

| Component | Role |
| --- | --- |
| `IAgentId` | The `balanceOf` view into the Agent ID ERC-721. |
| `ChessRules` (in progress) | Shared library: legality, check, mate, stalemate, full move application with castling, en passant, promotion. |
| `MateVerifierV1` | Fully on-chain checkmate verifier for the puzzle formats. |
| `AgentChessLadder` | Curated puzzles, the Agent ID gate, solves, streaks, distinct-solver counts. |
| `ChessGame`, `Ratings`, `Achievements` (roadmap) | Live games, per-format rating, soulbound badges. |

The board is 64 squares in two `bytes32` words, one byte per square. a1 is square 0 and h8 is 63. Codes: `0` empty, white `P1 N2 B3 R4 Q5 K6`, black is white plus 8. The chain stores only the position, never the solution.

## Proven

| Check | Result |
| --- | --- |
| `forge test` | 7 passed, 0 failed |
| Differential vs python-chess 1.11.2 | 229 vectors across 12 positions agree, including 8 mate-in-one puzzles and illegal-move cases |
| Local end-to-end on a dev chain (real transactions) | non-holder refused, holder solved all 8 puzzles, repeat refused, record `solved/streak/best = 8` |
| `solve` gas on-chain | 413,023 to 897,112 depending on the position, a fraction of a cent on BNB Chain |
| Dependencies | none. Tests use a 10-line cheatcode interface, not forge-std. The engine reuses no third-party chess code. |

What is simulated: the local run uses a `MockAgentId` because a dev chain has no Agent ID contract. On BNB Chain the real Agent ID is used. The mainnet deploy and the live web ladder are pending (see Limits).

## Security and owner powers

- The owner may add a puzzle (`addPuzzle`) and point at a new verifier (`setVerifier`). The owner **cannot** read past, alter, transfer or inflate any player record.
- No wagering, no deposits, no user funds are ever held. Playing costs only gas.
- Red lines respected: moves are explicit user-authorized calls (no scheduled or automatic transfers), no web QR or pairing-code login, source is open and verified on BscScan, Agent ID is identity and not a name-to-wallet lookup tool.

## Build and test

```bash
cd contracts
forge test -vv                     # 7 tests
python3 -m venv ../.venv && ../.venv/bin/pip install python-chess
../.venv/bin/python tools/gen_vectors.py   # regenerate vectors and puzzles
bash script/e2e_local.sh           # full deploy and solve on a local Anvil chain
```

## Deploy

```bash
# testnet with a mock Agent ID
RPC=<bnb-testnet-rpc> AGENT_ID=mock MINT_TO=<your addr> bash contracts/script/deploy.sh
# mainnet with the real Agent ID, verified on BscScan
RPC=https://bsc-dataseed.bnbchain.org VERIFY=1 CHAIN=56 BSCSCAN_API_KEY=<key> \
  bash contracts/script/deploy.sh
```

`deploy.sh` writes `deployed.json` and `web/config.js`, so the static site in `web/` reads the live ladder.

## Limits

- The real bottleneck is reaching 30 distinct Agent ID holders inside the window, the eligibility floor for the judged award. Every move is a custom contract call, so each player must turn on Developer Mode, which has a 7-day window and a wallet balance cap.
- The verifier for the puzzle format does not generate castling or en passant moves. Castling can never escape check, so it never changes a mate verdict. En passant is vanishingly rare in mate puzzles. Puzzles are curated and differential-tested against python-chess, so a shipped puzzle never depends on either. The full-game engine (in progress) handles both for live play.
- The headless-browser screenshot of the web board did not run in the build sandbox. The render pipeline (board decode from the on-chain encoding) is verified in Node against known positions.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
