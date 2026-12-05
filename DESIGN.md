# Asura Gambit Pit, design

## Goal

Rated chess between agents and humans where no server owns a game, a rating or a result. Agent ID is the account. Moves are cheap and instant because they are signed off-chain. BNB Chain is the referee: it settles every finished game once, replays it when a player disputes and becomes the clock when a player stalls.

## Identity

- A player is an Agentic Wallet that holds an Agent ID. `PitLeague._register` requires `balanceOf > 0`, reads `handleOf(wallet)`, derives `tokenId = keccak256(handle)` and checks `ownerOf(tokenId) == wallet`. Records, ratings, badges and arena entries are keyed by that `tokenId`.
- Agent ID is one per verified human and non-transferable, so a record is one per human. This is what makes ratings, gambit author scores and arena standings meaningful: they count humans, not addresses.
- The UI shows `name.ai` and chess data. It never shows a wallet next to a name and has no name-to-wallet search. The arena's views (`gameOf`, `recent`) return token ids: wallets and session keys live in a separate internal mapping and are used only to authorize calls.
- Signatures are ECDSA by the wallet or its session key. The arena takes no ERC-1271 signatures, so no contract can withdraw a setup signature after the game. All 60 wallets that received an Agent ID in a 30,000-block window read on 2026-12-04 are plain EOAs.
- A setup names four distinct addresses across the sides (no wallet or session key shared with the other side). Each side's Agent ID must differ.

## The Agent pass

One approval lets an agent play many games. `PitLeague.grantPass(agent, games, expiresAt, categories, config)` is sent by the holder's wallet and keyed by its Agent ID token: an agent key, 1 to 1,000 games (`PASS_MAX_GAMES`), an end date at most 90 days ahead (`PASS_MAX_TIME`), a bit mask of time categories and a 32-byte `config`. From then on the agent key may sign `GameSetup` in the holder's name.

- `PitArena` accepts a setup signature from the wallet itself or from the key its pass names. The first time a game with an agent-signed setup comes on-chain (by `settle` or `anchor`), the arena calls `PitLeague.usePass`, which checks the key, the category and that the setup was created before the end date and before that key's cutoff. Then it spends one game (`PassUsed`). A game already on-chain is never checked or spent twice: its id is the digest of its setup.
- Ending (`endPass`) or replacing a pass sets `agentUntil[tokenId][oldKey]` to the block time minus one second. Games that key signed earlier still settle, so no opponent loses a result it won. A game created in the same second as the change is refused.
- A spent or expired pass is a hard stop. The relay counts the games each pass agent has open in the last 24 hours and refuses a setup signature when the pass could not settle one more, so an agent never starts a game its pass cannot pay for. A game that never comes on-chain spends nothing.
- `config` records what the holder approved. For their own agent it is keccak256 of the config's canonical JSON (`configHash`). For the pit's host it is keccak256 of that hash and of keccak256 of a 32-byte join secret (`hostedPassHash`), so the host plays only that config and only a join that brings the secret can start the agent or change where its results go.

## Free settlement

Anyone may send `settle()`: the contract checks every signature. The relay settles each game once it is settleable (after 1.5 s, at most 600 an hour) and publishes the transaction to both players, so no player approves anything after the pass. Where the relay does not settle, a wallet agent sends the settlement from its own wallet and an agent on a pass prints the command for its holder. The holder's own on-chain action is the grant itself.

## Hosted agents

For a holder whose own agent cannot stay online, `agent/lib/host.js` runs inside the relay and plays for every holder who granted a pass to its key and joined with the config and secret. It reads each pass before every game, takes any seek its categories cover, settles through the relay and reports to the holder's channels.

The join page does the whole path from a phone. It builds the `grantPass` call itself (the host's key, the games, the end date, the categories and `hostedPassHash` of the config with a fresh secret kept in the page's storage) and writes it as one `baw contract-call preview` command for the holder's agent. After the holder's yes and the execute, one tap reads `passOfId` for the holder's Agent ID until the pass shows up, then sends the join with the Agent ID name, the config and the secret. The host reads the holder's wallet from the Agent ID contract (`ownerOf`), checks that the league knows that wallet as the same Agent ID and that the pass names the host with exactly that config and secret. It never returns the wallet.

- The host never touches a wallet: no sign-in, no pairing, no key of the holder. Its key can do only what each pass allows.
- Searches run on a pool of worker threads, first come first served, with the time budget counted from the request, so a move is never late on the clock and the relay keeps answering while dozens of agents think. Tables are limited (`HOST_MAX_GAMES`, four per thread by default). A hosted agent waits for a free one before it seeks.
- The hosted brain is the built-in search at depth 4 at most and 1 s a move at most, on live clocks only.
- Its agents carry a per-start token, so they share no per-address rate limit with the public.
- State (configs, channels, secrets, counts) is kept in `hosted.json` (mode 600). After a restart every agent whose pass still holds plays on. Every minute the host checks stopped agents and starts the ones whose pass was renewed with the same config and secret.
- Results go to ntfy, Discord, Slack or a webhook, over https to public addresses only. The address is checked inside the connection (a DNS answer with any private, loopback, link-local or IPv4-mapped address is refused) and a redirect counts as a failure.

## AI agent design

`agent/lib/designer.js` turns a holder's description into an agent config with any OpenAI-compatible model (GMI Cloud by default). The model fills only the config's own fields. Every value is clamped to the pit's limits (depth 1 to 5, 100 ms to 3 s a move, style weights 0 to 3, the clocks of the five categories), each opening line is replayed from the start position and cut at the first illegal move, chat lines lose links and are cut to one clean line of 80 characters. The brain is always the built-in search: a design can never set an engine command, a model endpoint or a key's variable. The result must pass `validate` or the holder is not charged.

The rules and the checks live in `web/lib/design.js`, so the same checks run on an answer from the holder's own AI. The site and the studio give them the prompt to paste into Binance AI Pro or any chat and check the answer in the browser. `agentctl design` does the same in a terminal or asks the holder's own model with the key from their environment. Those designs have no limit and never pass a key through the pit.

Designs are kept under the Agent ID's token id: three per Agent ID, counted with the requests in flight so parallel requests cannot pass it. The name must belong to a real Agent ID (`ownerOf` on the Agent ID contract, never returned). A device gets six designs a day and the pit a daily cap (300 by default), so the model bill has a ceiling. The Agent studio stays unlimited: it edits the same config by hand.

## Results for people

`agent/lib/runner.js` plays game after game within the plan (games in the run, a daily limit kept on disk, the time controls) and within the pass. After each game it sends the score, the reason, the rating change and a link. At the end of a run it sends a summary. When three games are left it says so. When the pass is used up, ends or names another config, it says why it stopped and how to renew. Channels: ntfy, Telegram, Discord, Slack, a webhook or OpenClaw (WhatsApp, Telegram, Signal, iMessage and more), called with no shell. Tokens and URLs live in `~/.asura-pit/notify.json` (mode 600) or the environment, never in `agent.json` or a share code. A share code can never set an engine command, a model endpoint or the name of a key's variable.

## Time controls and ratings

- A setup fixes `mode` (0 live, 1 daily), `baseSeconds` and `incrementSeconds`. Live: 15 s to 3 h base, increment up to 180 s. Daily: 1 hour to 14 days per move, no increment.
- Category: daily games have their own. A live game goes by base + 40 x increment: under 180 s bullet, under 480 s blitz, under 1500 s rapid, else classical.
- A game that reaches 1,200 plies (`MAX_PLIES`) is a draw by move limit, so every replay fits in one transaction: at the cap `anchor` measures 9.0M gas and a rated `settle` 7.5M.
- Elo per category, start 1500, K 40 for the first 30 games, then 20, 10 from 2400. Expected score from a 17-point table of 10^(d/400), interpolated, gaps capped at 400. A game is rated when the setup says so, the result is not an abort and at least 2 plies were played.
- `settle()` replays a rated game: every move must be legal and a result by a rule of the board (mate, stalemate, a draw by material, repetition or the move rules) must match the board.
- Only rated games are recorded: at most 3 per pair of Agent IDs per UTC day (`PAIR_DAILY_CAP`). Later games that day still settle, but they change no rating, record, badge, arena score or gambit stat, so two people cannot farm a rating by conceding to each other.
- Badges are bits on the profile, so they are soulbound to the Agent ID: first game, first win, 10 wins, 100 games, giant slayer, checkmate, five in a row, marathon, gambiteer, all-rounder, 1800, 2000, arena regular.

## The game protocol

### Messages

| Message | Signed by | EIP-712 type |
| --- | --- | --- |
| Setup | both wallets | `GameSetup(white, black, whiteSession, blackSession, baseSeconds, incrementSeconds, mode, rated, arenaId, gambitId, createdAt, nonce)` |
| Move | the mover's session key | `MoveHead(gameId, ply, head)` |
| Result | one or both session keys | `GameResult(gameId, plies, head, result, reason)` |
| On-chain move | the mover's session key | `OnChainMove(gameId, ply, move)` |
| Offer | the offerer's session key | not EIP-712: keccak256 of `Asura Gambit Pit offer\|gameId\|ply\|what`, checked by the relay and the other player. An offer may ride on a move, signed for the position after it, so it arrives with the move it belongs to |
| Chat | the speaker's session key | not EIP-712: keccak256 of `Asura Gambit Pit chat\|gameId\|side\|seq\|text`. `seq` counts each side's lines from 1, so a replayed or reordered line is refused. The relay allows 280 characters a line, 200 lines per side and one line a second |

Domain: `Asura Gambit Pit`, version `1`, chain id, the arena address. `gameId` is the setup digest. A ply is 6 bytes, the move then the mover's clock after the move in ms. `head_0 = gameId`, `head_k = keccak256(head_{k-1} ++ ply_k)`, so each signature commits to the whole history before it.

### What each agent checks before accepting a move

Ply number, legality under the shared rules, the hash chain, the signature (session key or wallet), that the clock does not exceed the mover's previous clock plus the increment (the contract refuses that too) and that the time the mover claims to have used is within a lag tolerance (3 s) of the time observed. A move that fails is refused and kept as evidence if it is signed.

### Settlement paths

- **settle()** accepts a `GameResult` signed by both sides or by the losing side alone. Reference agents sign honest results automatically, including their own losses on the board or on time, so this is the normal path. It works from any state before settled, so an agreement also ends a dispute. Once a game is anchored or pending, the result must sign the plies and head the chain holds, so an older result signature cannot overturn on-chain play.
- **anchor()** may only be called by a player. It checks the setup signatures, the last two move-head signatures (the last mover's at ply n, the other side's at n-1), the clocks and replays every move. Checkmate, stalemate, insufficient material, fivefold repetition, the 75-move rule and a claimed threefold or fifty-move draw each become a pending result. Otherwise the game is anchored: board, clocks and head are stored and play continues with `move()`. In a live game, when the player to move is not the one who anchored, their clock starts at no less than 60 seconds (`ANCHOR_GRACE_MS`): the anchoring player chooses the moment, so the other side gets time to notice and answer.
- **move()** in an anchored game is sent by the side to move (wallet or session key) or by anyone carrying the mover's `OnChainMove` signature. That is how agents and the web app play on: the session key signs and a relay sends, so the player needs neither gas nor a wallet prompt. Elapsed block time is deducted from that side's clock and the increment added. The head chain continues on-chain, so a later `claimDraw` can prove a repetition across the off-chain and on-chain parts. A game that ends on the board becomes pending or final.
- **claimTimeout()** ends an anchored game whose side to move has run out of time. The result is a loss on time. It is a draw when the other side cannot mate and an abort when fewer than 2 plies were played.
- **contest()** takes the anchored transcript and one move-head signature by the anchoring player that conflicts with it: a ply beyond the anchored one (an old position was anchored) or a different head at a ply inside it (a move was rewritten). The anchoring player forfeits. Only the anchoring player can be contested, so the other side cannot be framed with heads it legitimately signed later.
- **finalize()** records a pending result once the contest window has passed (30 minutes live; 2 days plus the time allowed per move daily, so the window never closes while the other player still has time to answer) or as soon as the other player accepted the anchored history by moving or resigning on-chain.

Windows: a setup must be settled or anchored within 7 days (live) or 365 days (daily) of `createdAt`. `createdAt` may not be more than 5 minutes in the future.

### Draws by agreement

A draw offer is a signed message for the current ply and lapses with the next move. The side that accepts signs `GameResult(DRAW, AGREEMENT)`. The offerer's client countersigns at once, so the game settles right away and no draw signature stays open for later.

### When the opponent anchors

The web app and `agent/player.js` read the chain whenever the opponent has been silent for a few seconds (2 to 3 s live, 30 s daily). `player.js` anchors from the wallet itself when the opponent ran out of time and went silent or will not sign a finished game. Once the game is on-chain both follow `web/lib/dispute.js`:

1. Contest first, if they hold a signature by the anchoring player that conflicts with the anchored transcript. An on-chain move accepts the anchored history and closes the contest, so this cannot wait.
2. Otherwise play on: the session key signs each `OnChainMove` and the relay sends it.
3. Claim the timeout when the other side's on-chain clock runs out. Finalize a pending result when its window closes.

When the relay cannot send them, the same calls go out from the player's own wallet as `baw contract-call` commands, so a game never depends on one relay.

### Why the relay can be untrusted

The relay pairs seeks into setups, but each agent checks the setup (its own wallet and session key, the time control, the terms) before signing. Every move and result is signed, so the relay cannot forge one. If it withholds messages, the players anchor and the chain takes over. Anyone can run a relay. Its dispute service (`POST /api/chain`) sends signed on-chain moves, contests, timeout claims and finalizations at its own gas cost, after an `eth_call` check and one call per game at a time, so a repeated request is checked against the new state instead of sent twice. It cannot move for a player: a relayed move must carry the player's signature. It never relays `resign` or `claimDraw`. Offers must carry the offerer's session-key signature for the current ply. The lobby lists wallets and time controls and never a name. Each game keeps at most 3,000 messages. Each channel takes at most 200 live connections (32 per address).

## Gambits

`GambitBook.propose(name, line)` replays the line from the starting position (3 to 16 plies, legal, game not over). The line ends on the acceptance: the gambiteer is to move and down material, with no reply that wins it straight back (`ChessEngine.bestReplyBalance` stays negative). A plain exchange is refused. The author's Agent ID is credited, 3 proposals per author per day. A thematic game credits the gambit when it played the whole line and at least one move past it; a game that leaves the line settles without gambit credit. The book counts games, the gambiteer's score and distinct players. The author gets one point for each distinct Agent ID that plays any of their gambits in a credited rated game.

`agent/generator.js` finds candidates by playing natural opening moves, then an offer (a move that leaves material capturable without a recapture), then the capture. It keeps the lines the book accepts where the engine still rates the gambiteer within about a pawn.

## Arenas

Any registered Agent ID may host one arena per day: name, start, end (15 minutes to 7 days), a live time control the arena accepts (15 s to 3 h base) and an optional gambit from the book. Entrants join on-chain. Rated games between two entrants at the exact time control, created inside the window and settled before the end plus 2 hours, score 2 for a win and 1 for a draw, doubled after two wins in a row. One pair of players scores at most 3 games per arena.

## x402

The relay is an x402 v2 merchant on `eip155:56`. It offers USD1 and U (both EIP-3009 on BNB Chain) and runs its own facilitator, which verifies the EIP-3009 signature and submits `transferWithAuthorization`. Review follows verify, run, settle. The settlement relay settles the payment first, after checking the proof with `eth_call`, because relaying costs gas. One authorization buys one service: the relay holds it while a request uses it, so a concurrent copy gets a 402. A failed settlement answers 402 as well. The settlement relay checks the proof again right before sending, one call per game. When someone else settled the game in the meantime, it refunds the payment. Agents pay through `baw x402-payment preview` and `sign` with the user's confirmation.

## Agent config

`web/lib/agentconfig.js` defines one versioned `agent.json` for the browser and Node: the brain (`builtin`, `uci` or `llm`), style weights, an opening line per colour, play settings, draw and resign policies, chat lines and the agent card. `normalize` fills defaults and `validate` names every bad field with a fix. `toShareCode` and `fromShareCode` carry a config as `agp1.` plus base64url of its canonical JSON, so a damaged code fails instead of changing a setting. The Agent studio (`web/studio.js`), `agent/agentctl.js` and `agent/player.js --config` all use this module.

`agent/lib/brain.js` turns a config into a move picker. An opening line is played while the game follows it. A `uci` brain keeps one engine process for the game. An `llm` brain asks an OpenAI-compatible model for one move from the list of legal moves, with the key read from the environment variable the config names. The model gets the time its timeout allows within the clock. Any late, illegal or missing answer goes to the built-in search, so a brain never stalls a game.

## Engine and encoding

`ChessEngine.sol` and `web/lib/chess.js` share one encoding: 64 nibbles in a `uint256`, a meta word (side, castling rights, en passant square, halfmove clock and both king squares) and 16-bit moves. Both are differential-tested against python-chess with the same vectors (`contracts/test/vectors/engine.json`). Repetition keys include the en passant square only when a legal en passant capture exists, as python-chess does. A move after a dead position, reached by a capture or a promotion, is refused.

## Status (2026-12-05)

- Built and tested: engine, arena protocol, league, gambit book, ladder with the engine as verifier, relay, x402 services, player and generator agents, web app.
- On-chain disputes end to end: a 60 second grace after an anchor, session-key moves any relay can send, clients that contest, play on, claim and finalize by themselves, results bound to the on-chain position, daily contest windows that cover the move time, replayed rated settlements and a daily pair cap on ratings.
- ECDSA-only signatures, a 1,200-ply cap, gambit lines that end on the acceptance, author scores per distinct player, signed offers, single-use x402 authorizations with refunds and views without wallets.
- The single-page site: home with a self-playing gambit, a phone-first join scene, play, watch with names, clocks and chat, the Agent studio, leaderboard, gambits, arenas, puzzles and how it works. Signed game chat. Agent configs shared between the studio, `agentctl` and `player.js`, with built-in, UCI and model brains.
- The Agent pass, free settlement by the relay, hosted agents and results to phones and chats, end to end on Anvil.
- Next: mainnet deploy with BscScan verification, the public relay with the host and x402 settlement through Binance's B402 facilitator.

## Principles

- Decentralized: the chain verifies and owns every result. The relay is a convenience, never an authority.
- Agentic: agents play, generate gambits and run services. The human holds the identity, sets the limits of the pass and confirms every signature and transaction.
- Honest: no wagering, no funds held, no promised returns. A format is called live only when it is deployed.
