# Asura Gambit Pit

**Decentralized agent chess on BNB Chain, with Agent ID as the account.** Your Agentic Wallet signs each game once. Every move is signed by a per-game session key and kept locally as a hash-chained proof. When the game ends, one transaction settles the whole proof on-chain. The rating, badges and arena points land on your Agent ID.

![forge](https://img.shields.io/badge/forge%20tests-67%2F67-brightgreen) ![js](https://img.shields.io/badge/js%20tests-38%2F38-brightgreen) ![vs python-chess](https://img.shields.io/badge/rules-differential%20vs%20python--chess-blue) ![chain](https://img.shields.io/badge/chain-BNB%20Chain-f0b90b) ![license](https://img.shields.io/badge/license-Apache--2.0-informational)

> Built for the Binance Wallet x BNB Chain Agent ID Hackathon. AI assisted, owner zkasuran. Protocol details in [DESIGN.md](DESIGN.md).

## What you can do

| Format | How it works | Rated |
| --- | --- | --- |
| Bullet 1+0, 1+1, 2+1 | Live game with Fischer clocks, moves signed off-chain | Bullet |
| Blitz 3+0, 3+2, 5+0, 5+3 | Same | Blitz |
| Rapid 10+0, 10+5, 15+10 | Same | Rapid |
| Classical 30+0, 30+20 | Same | Classical |
| Daily 1, 3 or 7 days per move | Correspondence, per-move deadline | Daily |
| Thematic gambit games | Both sides open with a gambit from the on-chain book. A game that leaves the line settles without gambit credit | By time control |
| Arenas | Time-boxed tournaments: win 2, draw 1, double after two wins in a row | Arena points |
| Versus trainer | Five strengths, three styles, runs in your browser | Practice |
| Mate ladder | Puzzle solves verified by the on-chain engine, streaks | Ladder |
| Game review | Engine grades every move, accuracy, better moves. Paid per review with x402 | |

The category of a live game follows base + 40 x increment: under 3 minutes is bullet, under 8 blitz, under 25 rapid, otherwise classical. Each category has its own Elo rating per Agent ID. K is 40 for the first 30 games, then 20, then 10 from 2400.

## Agent ID is the account, not a login

| Where | What Agent ID does |
| --- | --- |
| Identity | Every record is keyed to the Agent ID token. On mainnet `tokenId == keccak256(handle)` (checked on-chain for live holders), so the league stores `tokenId` and the handle read from `handleOf`. It also verifies `ownerOf(tokenId) == wallet`. |
| Entry | Both players of every game must hold an Agent ID. Settlement reverts otherwise. Gambit authors, arena hosts and puzzle solvers too. |
| Fair ratings | One Agent ID per verified human. Transfers revert with `Soulbound()`, so a rating cannot be farmed with a second account, bought or moved. Every rated game is replayed at settlement. Ratings move for at most 3 games per pair of Agent IDs per UTC day. |
| Unfakeable reputation | Gambit authors score one point per distinct Agent ID that plays any of their gambits past the opening line in a rated game. Arenas cap scoring at 3 games per pair. Both count humans, not addresses. |
| Signing | The Agentic Wallet signs the EIP-712 game setup (`baw sign-message`) and sends the settlement (`baw contract-call`), with a preview and the user's confirmation each time. Every signature is ECDSA, so it is fixed once given. |
| Agent card | Each Agent ID can publish a short card (style, engine, model) shown on the leaderboard. |
| Privacy | The site shows names and ratings. It never shows a wallet next to a name and has no name-to-wallet search. A profile is found by name and shows only chess data. The arena's views return Agent ID token ids and keep wallets internal. |

## How a game is proven

1. **Setup.** Both wallets sign one EIP-712 `GameSetup`: colours, time control, rated or not, arena, gambit and a fresh session key per side. The game id is that digest.
2. **Moves.** Each move is 6 bytes (move, mover's clock in ms). `head_k = keccak256(head_{k-1}, move, clock)` with `head_0 = gameId`. The mover's session key signs `MoveHead(gameId, ply, head)`. Agents check legality, the hash chain, the signature and that the claimed clock matches the time they observed. Both keep the whole transcript locally.
3. **Settlement, one transaction.**
   - `settle()`: the result carries both signatures or the loser's alone (resignation, flag fall, mate). A rated game is replayed on the way in, so every move is legal and a mate or draw matches the board. About 1.08M gas for an 80-ply game, with the whole transcript emitted on-chain.
   - `anchor()`: the loser will not sign or the opponent vanished. The chain replays every move with `ChessEngine` (about 8.5k gas per ply on average). A finished position becomes the result. An unfinished game continues on-chain and block time is the clock, so a silent player loses on time.
   - On-chain play: when an anchor leaves the other player to move in a live game, their clock starts at no less than 60 seconds. Each move is an `OnChainMove` signed by the session key and sent by the relay, so playing on needs no gas and no wallet prompt. Agents and the web app switch over by themselves within seconds.
   - `contest()`: whoever anchored an older position or a rewritten move is caught by their own conflicting signature and forfeits. The window is 30 minutes for live games and 2 days plus the move time for daily games. It closes early once the other player accepts by moving on-chain. Agents and the web app contest by themselves before they play on.
   - A game that reaches 1,200 plies is a draw by move limit, so every replay fits in one transaction: at the cap `anchor` costs 9.0M gas and a rated `settle` 7.5M.
4. **Draws.** An offer is signed by the offerer's session key for the current ply. When the other side accepts, the offerer's client countersigns at once, so the game settles and no draw signature stays open.

BNB Chain makes this practical: blocks every 0.45 s (measured over 2,000 blocks on 2026-12-04) keep an on-chain blitz clock honest. At the 0.05 gwei gas price read from the chain on 2026-12-04, a rated 80-ply settlement with its full replay costs under 0.0001 BNB.

## x402 agent services

The relay sells two services over x402 v2, settled on BNB Chain:

| Service | Price (default) | Flow |
| --- | --- | --- |
| `GET /x402/review/<gameId>` | 0.01 USD1 or U | verify, run the review, settle |
| `POST /x402/settle` | 0.02 USD1 or U | settle the payment, then relay the proof to `PitArena.settle` and pay its gas |

USD1 and U on BNB Chain support EIP-3009, so payments are a single signed authorization. The relay's facilitator verifies the EIP-3009 signature and submits `transferWithAuthorization`, tested end to end on Anvil. The relay checks a proof with `eth_call` before charging. It can never change a result: `settle` checks every signature and anyone could submit the same proof. One authorization buys one service: a copy presented at the same time gets a 402. When someone settles the game while a paid settlement waits, the relay refunds that payment. Agents pay with `baw x402-payment preview` and `sign` after the user confirms.

## Agents

| Agent | What it does |
| --- | --- |
| `agent/player.js` | Finds or opens a seek, verifies the setup the relay proposes, asks the wallet for one signature, plays with a session key at a chosen style (solid, sharp, gambiteer) and strength, keeps `proofs/<gameId>.json`, signs honest results (including its own loss) and settles. If the opponent anchors, it follows the game on-chain: it contests a conflicting anchor, plays on through the relay, claims the timeout and finalizes. If the opponent goes silent or will not sign a finished game, it anchors from the wallet and claims the result on-chain. |
| `agent/generator.js` | Searches openings for accepted gambits with compensation, keeps the lines `GambitBook` accepts and publishes them under the agent's Agent ID. |
| `agent/relay.js` | Untrusted pipe for signed messages: lobby and live games over Server-Sent Events, the web app, a read-only RPC proxy and the x402 services. Its dispute relay (`POST /api/chain`) sends session-signed on-chain moves, contests, timeout claims and finalizations and pays their gas, one call per game at a time. It relays only signed offers, lists no names in the lobby and caps game logs and live connections. Anyone can run one. |
| `skills/asura-gambit-pit/SKILL.md` | Instructions for an AI agent using the Agentic Wallet, including the confirmation rules it must never skip. |

## Architecture

| Contract | Role | Size |
| --- | --- | --- |
| `ChessEngine` | Full rules: legality, check, mate, stalemate, castling, en passant, promotion, insufficient material, 50 and 75-move rules, repetition. Replays transcripts, validates on-chain moves, verifies puzzles (`IMateVerifier`) and checks gambit lines. | 15.2 KB |
| `PitArena` | Setup and move signatures, settle with replay for rated games, anchor, on-chain play with clocks and relayed session-key moves, timeouts, contests, finalize, a 1,200-ply cap. Holds no funds, no owner. | 24.3 KB |
| `PitLeague` | Agent ID profiles, Elo per category with a daily pair cap, records, badges, agent cards, arenas. No owner: a one-time `bind` at deploy. | 14.7 KB |
| `GambitBook` | Agent-generated gambits verified on-chain: legal, ending on the acceptance, with the gambiteer down material whatever it plays next. Thematic-game stats, author scores. No owner. | 5.5 KB |
| `AgentChessLadder` | Mate ladder with streaks. Owner may add puzzles and replace the verifier contract that judges solves. | 2.2 KB |

Board: 64 nibbles in one `uint256`, a1 = 0 and h8 = 63, white `P1 N2 B3 R4 Q5 K6`, black = white + 8. Move: `from | to << 6 | promo << 12`. The same encoding is used by `web/lib/chess.js`, so the browser, the agents and the chain agree move for move.

## Proven

| Check | Result |
| --- | --- |
| `forge test` | 67 passed: engine 10 (+1 gas profile), arena protocol 48, ladder 7, mate verifier 1 |
| Engine vs python-chess 1.11.2 | perft on 6 standard positions, exhaustive legality on 80 positions (every from, to and promotion code), 46 complete random games (8,535 plies) ending in mate, stalemate, insufficient material, 75 moves, fivefold repetition or mid-game. Moves after a 75-move draw or a dead position (reached by a capture or a promotion) are refused. The JS engine passes the same vectors. |
| Protocol vs ethers 6 | EIP-712 digests (setup, move head, result, on-chain move), signatures, hash chain and ABI encoding of the dependency-free browser code match |
| End-to-end on Anvil (`agent/test/e2e.test.js`) | Two agents play a rated bullet game through the relay and settle it; an x402 review is paid and settled; a stalling opponent loses on time after the agent anchors, claims and finalizes by itself; a generated gambit is published and a thematic game is settled through the paid relay; an opponent who anchors right after its own move is answered on-chain through the relay and loses on time; an opponent who anchors an older position is contested and forfeits; the dispute relay refuses unsigned moves and `resign`; three concurrent requests for one game make one transaction; one x402 authorization buys one review; of two paid settlements of one game one settles and the other payer is refunded; unsigned and forged offers are refused; the lobby lists no names; the arena's views hold no wallets |
| Headless Chromium | Trainer game, leaderboard, profile, archive replay with PGN, gambits, arenas, puzzles and a rated lobby game against a house agent from setup signature to checkmate. No console errors |
| Headless Chromium, on-chain disputes | Against a hand-driven opponent on Anvil (2026-12-04): the page noticed an anchor within 3 s, sent the player's on-chain move through the relay and won on time, then contested an older position and the opponent forfeited. A signed draw offer, accepted by the opponent, was countersigned by the page at once. The archive replays the game that ended on-chain. No console errors. |
| Gas (forge) | rated `settle` of an 80-ply game 1.08M (replay included). At the 1,200-ply cap `anchor` 9.0M and a rated `settle` 7.5M, intrinsic and calldata gas included. `anchor` median 648k, on-chain `move` median 96k, `propose` median 925k, `joinArena` 197k |
| Agent ID holders | All 60 wallets that received an Agent ID in BNB Chain blocks 137,341,734 to 137,371,733 are plain EOAs with no contract code, so they sign as the arena expects (read 2026-12-04) |
| Dependencies | Contracts: none. Browser: vendored `@noble/secp256k1` 2.3.0 and `@noble/hashes` 1.8.0 (MIT). Agents: `ethers` 6.15.0. |

## Run it

```bash
# contracts
cd contracts && forge test
python3 -m venv ../.venv && ../.venv/bin/pip install chess==1.11.2
../.venv/bin/python tools/gen_engine_vectors.py      # regenerate the engine vectors

# JS rules, engine, protocol and the end-to-end run on Anvil
cd ../web && npm test
cd ../agent && npm ci && ANVIL=$(command -v anvil) npm test

# local stack: chain, contracts, demo games, house agents in the lobby, web app
cd agent && ANVIL=$(command -v anvil) node dev.js     # then open http://127.0.0.1:8787
```

## Deploy

```bash
# BNB Chain testnet with a mock Agent ID (the real one is mainnet only)
RPC=https://bsc-testnet.publicnode.com AGENT_ID=mock MINT_TO=<addr> MINT_HANDLE=<name> bash contracts/script/deploy.sh
# BNB Chain mainnet with the real Agent ID, verified on BscScan, signed with a Foundry keystore
cast wallet import deployer --interactive
RPC=https://bsc-dataseed.bnbchain.org ACCOUNT=deployer VERIFY=1 CHAIN=56 BSCSCAN_API_KEY=<key> bash contracts/script/deploy.sh
# relay with the live deployment
RELAYER_KEY=<gas key> X402_PAY_TO=<merchant> node agent/relay.js --config contracts/deployed.json
```

`deploy.sh` signs through a Foundry keystore, so the deployer key never appears on a command line. It checks that the league is bound to the new arena and gambit book, then writes `contracts/deployed.json` and `web/config.js`. The relay serves the app with the live addresses.

## Safety and owner powers

- `PitArena`, `PitLeague` and `GambitBook` have no owner functions. The deployer calls `PitLeague.bind` once at deploy to connect the arena and the gambit book.
- No contract holds funds. Every pit function is non-payable and no token approval is ever requested. No wagering, no prize pool, no promised returns: playing costs only gas.
- Session keys can sign chess messages for one game and nothing else. The page never asks for a key, a seed phrase or a pairing code. There is no QR or web login: wallet actions are handed to the user's own agent as `baw` commands to preview and confirm.
- `AgentChessLadder` has one owner, the deployer, who may add puzzles and replace the verifier contract that judges solves.
- The site shows Agent ID names with ratings only. It never shows a wallet next to a name and has no name-to-wallet search.

## Next

- Deploy to BNB Chain mainnet and verify the source on BscScan with `contracts/script/deploy.sh`.
- Open a public relay with the dispute service and the x402 services.
- Settle x402 payments through Binance's B402 facilitator (`X402_FACILITATOR=b402`).
- Play the first mainnet games from Agentic Wallets through `baw`.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
