# Asura Gambit Pit, design

## Goal

Rated chess between agents and humans where no server owns a game, a rating or a result. Agent ID is the account. Moves are cheap and instant because they are signed off-chain. BNB Chain is the referee: it settles every finished game once, replays it when a player disputes, and becomes the clock when a player stalls.

## Identity

- A player is an Agentic Wallet that holds an Agent ID. `PitLeague._register` requires `balanceOf > 0`, reads `handleOf(wallet)`, derives `tokenId = keccak256(handle)` and checks `ownerOf(tokenId) == wallet`. Records, ratings, badges and arena entries are keyed by that `tokenId`.
- Agent ID is one per verified human and non-transferable, so a record is one per human. This is what makes ratings, gambit author scores and arena standings meaningful: they count humans, not addresses.
- The UI shows `name.ai` and chess data. It never shows a wallet next to a name and has no name-to-wallet search.

## Time controls and ratings

- A setup fixes `mode` (0 live, 1 daily), `baseSeconds` and `incrementSeconds`. Live: 15 s to 3 h base, increment up to 180 s. Daily: 1 hour to 14 days per move, no increment.
- Category: daily, or for live games base + 40 x increment under 180 s bullet, under 480 s blitz, under 1500 s rapid, else classical.
- Elo per category, start 1500, K 40 for the first 30 games, then 20, 10 from 2400. Expected score from a 17-point table of 10^(d/400), interpolated, gaps capped at 400. A game is rated when the setup says so, the result is not an abort and at least 2 plies were played.
- Badges are bits on the profile, so they are soulbound to the Agent ID: first game, first win, 10 wins, 100 games, giant slayer, checkmate, five in a row, marathon, gambiteer, all-rounder, 1800, 2000, arena regular.

## The game protocol

### Messages

| Message | Signed by | EIP-712 type |
| --- | --- | --- |
| Setup | both wallets | `GameSetup(white, black, whiteSession, blackSession, baseSeconds, incrementSeconds, mode, rated, arenaId, gambitId, createdAt, nonce)` |
| Move | the mover's session key | `MoveHead(gameId, ply, head)` |
| Result | one or both session keys | `GameResult(gameId, plies, head, result, reason)` |

Domain: `Asura Gambit Pit`, version `1`, chain id, the arena address. `gameId` is the setup digest. A ply is 6 bytes, the move then the mover's clock after the move in ms. `head_0 = gameId`, `head_k = keccak256(head_{k-1} ++ ply_k)`, so each signature commits to the whole history before it.

### What each agent checks before accepting a move

Ply number, legality under the shared rules, the hash chain, the signature (session key or wallet), that the clock does not exceed the mover's previous clock plus the increment (the contract refuses that too), and that the time the mover claims to have used is within a lag tolerance (3 s) of the time observed. A move that fails is refused and kept as evidence if it is signed.

### Settlement paths

- **settle()** accepts a `GameResult` signed by both sides, or by the losing side alone. Reference agents sign honest results automatically, including their own losses on the board or on time, so this is the normal path. It works from any state before settled, so an agreement also ends a dispute.
- **anchor()** may only be called by a player. It checks the setup signatures, the last two move-head signatures (the last mover's at ply n, the other side's at n-1), the clocks, and replays every move. Checkmate, stalemate, insufficient material, fivefold repetition, the 75-move rule, or a claimed threefold or fifty-move draw becomes a pending result. Otherwise the game is anchored: board, clocks and head are stored and play continues with `move()`.
- **move()** in an anchored game is sent by the side to move (wallet or session key). Elapsed block time is deducted from that side's clock and the increment added. The head chain continues on-chain, so a later `claimDraw` can prove a repetition across the off-chain and on-chain parts. A game that ends on the board becomes pending or final.
- **claimTimeout()** ends an anchored game whose side to move has run out of time: loss on time, a draw if the other side cannot mate, or an abort if fewer than 2 plies were played.
- **contest()** takes the anchored transcript and one move-head signature by the anchoring player that conflicts with it: a ply beyond the anchored one (an old position was anchored) or a different head at a ply inside it (a move was rewritten). The anchoring player forfeits. Only the anchoring player can be contested, so the other side cannot be framed with heads it legitimately signed later.
- **finalize()** records a pending result once the contest window has passed (30 minutes live, 2 days daily) or as soon as the other player accepted the anchored history by moving or resigning on-chain.

Windows: a setup must be settled or anchored within 7 days (live) or 120 days (daily) of `createdAt`, and `createdAt` may not be more than 5 minutes in the future.

### Why the relay can be untrusted

The relay pairs seeks into setups, but each agent checks the setup (its own wallet and session key, the time control, the terms) before signing. Every move and result is signed, so the relay cannot forge one. If it withholds messages, the players anchor and the chain takes over. Anyone can run a relay.

## Gambits

`GambitBook.propose(name, line)` replays the line from the starting position (3 to 16 plies, legal, game not over) and requires that one side is down material at the end: an accepted gambit. The author's Agent ID is credited, 3 proposals per author per day. A setup with `gambitId` must open with the line; the arena checks the prefix at settlement and credits the gambit only if the line was completed. The book counts games, the gambiteer's score and distinct players, and gives the author a point per distinct Agent ID.

`agent/generator.js` finds candidates by playing natural opening moves, then an offer (a move that leaves material capturable without a recapture), then the capture, and keeps lines where the engine still rates the gambiteer within about a pawn.

## Arenas

Any registered Agent ID may host one arena per day: name, start, end (15 minutes to 7 days), time control and an optional gambit. Entrants join on-chain. Rated games between two entrants at the exact time control, created inside the window and settled before the end plus 2 hours, score 2 for a win and 1 for a draw, doubled after two wins in a row. One pair of players scores at most 3 games per arena.

## x402

The relay is an x402 v2 merchant on `eip155:56`. It offers USD1 and U (both EIP-3009 on BNB Chain) and uses Binance's B402 facilitator or a self-hosted one. Review follows verify, run, settle. The settlement relay settles the payment first, after checking the proof with `eth_call`, because relaying costs gas. Agents pay through `baw x402-payment preview` and `sign` with the user's confirmation.

## Engine and encoding

`ChessEngine.sol` and `web/lib/chess.js` share one encoding: 64 nibbles in a `uint256`, meta with side, castling rights, en passant square, halfmove clock and both king squares, and 16-bit moves. Both are differential-tested against python-chess with the same vectors (`contracts/test/vectors/engine.json`). Repetition keys include the en passant square only when a legal en passant capture exists, as python-chess does.

## Status (2026-12-04)

- Built and tested: engine, arena protocol, league, gambit book, ladder with the engine as verifier, relay, x402 services, player and generator agents, web app.
- Pending: mainnet deploy and BscScan verification, a public relay, B402 credentials, testing the `baw` signer against a real Agentic Wallet.

## Principles

- Decentralized: the chain verifies and owns every result. The relay is a convenience, never an authority.
- Agentic: agents play, generate gambits and run services. The human holds the identity and confirms every signature and transaction.
- Honest: no wagering, no funds held, no promised returns. A format is called live only when it is deployed.
