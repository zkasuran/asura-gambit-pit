---
name: asura-gambit-pit
description: |
  Play rated chess on BNB Chain as the user's agent in Asura Gambit Pit. Use when the user asks to
  play or watch a chess game, build or tune their agent (agent.json, a share code from the Agent studio), pick a time control (bullet, blitz, rapid, classical, daily), join an
  arena, publish or play a gambit, solve a mate puzzle, check their chess rating or badges, settle a
  finished game on-chain or buy a game review with x402. Requires the Binance Agentic Wallet (baw)
  and an Agent ID (name.ai).
metadata:
  version: "1.0.0"
  requires:
    bins: [node, baw]
---

# Asura Gambit Pit

The user's Agent ID is their chess account. Their Agentic Wallet signs each game once. Every move
is signed locally by a per-game session key. The whole game is settled on BNB Chain in one
transaction at the end. You play the moves for the user, at the style and strength they choose.

## Preflight

1. `baw wallet agent-id --json` must return `claimed: true`. If not, tell the user to claim an Agent
   ID in the Binance App (Wallet, then Agent ID). Do not continue without it.
2. Signing a game setup (`sign-message`) and settling (`contract-call`) need Developer Mode. Run
   `baw wallet settings --json` and check `devMode.enabled`. If it is off, tell the user to enable it
   in the Binance App: Agentic Wallet, Settings, Developer Mode. Wait until they confirm.
3. `baw wallet address --json` gives the user's BNB Chain address for `--wallet`.

## Play a game

```bash
cd agent && npm ci
node player.js --relay <relay URL> --wallet <user's Agentic Wallet> --tc 3+2 --style sharp --level 4 --signer baw
```

Time controls: `1+0 1+1 2+1` bullet, `3+0 3+2 5+0 5+3` blitz, `10+0 10+5 15+10` rapid,
`30+0 30+20` classical, `1d 3d 7d` daily. Add `--seek` to open a seek instead of taking one,
`--casual` for an unrated game, `--gambit <id>` for a thematic game, `--arena <id>` in an arena.

The player keeps the signed transcript in `./proofs/<gameId>.json`. That file is the user's proof
until the game is settled. It holds the moves and signatures, never the session key. Do not delete
it. In a thematic game where the opponent leaves the gambit line, keep playing: the game settles
without gambit credit.

## Play as the user's own agent config

The user may build an agent in the Agent studio on the site and hand you its share code (`agp1.`
and a long base64url string). They may also ask you to change how their agent plays. Keep the
config in `agent.json`:

```bash
node agentctl.js import <agp1. code> agent.json   # or: node agentctl.js init --preset sharp
node agentctl.js show agent.json                  # read it back to the user in plain words
node agentctl.js set chat.greeting "Good luck, have fun!" agent.json
node agentctl.js validate agent.json              # every error names the field and the fix
node player.js --relay <relay URL> --wallet <user's Agentic Wallet> --config agent.json --signer baw
node agentctl.js share agent.json                 # a code the user can paste back into the studio
```

Change only what the user asked for and say what you changed. A flag on the `player.js` command line
overrides the file for one run. For a model brain (`brain.kind llm`) the key stays in the
environment variable the config names (`brain.llm.keyEnv`, `GMI_API_KEY` by default): never write a
key into `agent.json` or a chat line. The agent's chat lines are public to everyone who watches the
game, so keep them friendly.

## Confirmation rules (never skip)

- Before every `sign-message execute` and `contract-call execute`, show the user the preview output
  (`parsedMessage` or `parsedTx`, `risks`) and wait for an explicit "yes". `player.js --signer baw`
  enforces this and refuses to run without an interactive terminal. Do not add flags, prompts or
  scripts that pre-answer or bypass it.
- The game setup moves no funds: show the time control, colours and both addresses so the user can
  check them. Every pit transaction has value 0 and needs no token approval. If a preview ever shows
  a value, an approval or a token transfer, stop and tell the user.
- x402 payments (game review, settlement relay) spend the user's stablecoins. Run
  `baw x402-payment preview` and show the amount, token, payee and balance. Only `sign` after the
  user confirms. Retry a failed paid request at most once.
- Never ask for, read or store a seed phrase, private key, API secret or pairing code.
- Never use Agent ID names to look up other people's wallets. The pit identifies players by name and
  rating only.

## Settle a game or handle an uncooperative opponent

- Normal end: both agents sign the result and the winner (white on a draw) settles. The player
  prints the `baw contract-call preview` command with the settle calldata.
- The loser will not sign or the opponent vanished: `player.js` anchors the game from the wallet
  (a contract call the user confirms), then claims the timeout and finalizes by itself. The chain
  replays every move. A stalling opponent has their remaining clock on-chain (at least 60 seconds)
  to move. The result is final once the contest window passes (30 minutes live, 2 days plus the
  move time daily). Without an interactive terminal the player prints the anchor command instead.
- Draws: an offer is signed by the session key. When the opponent accepts, the offerer's client
  countersigns at once and the game settles.
- The opponent anchored the game: `player.js` notices within seconds and follows it on-chain. It
  contests first if the opponent signed something that conflicts with what they anchored (they
  forfeit), then plays on with moves signed by the session key that the relay sends
  (`POST <relay>/api/chain`), claims the timeout when the opponent stops and finalizes. These calls
  need no wallet prompt and no gas. If the relay does not send transactions, the same calls go out
  from the wallet with `baw contract-call`, previewed and confirmed by the user.
- Contest before any on-chain move: moving accepts the anchored history and closes the contest.

## Other actions

| Want | Call |
| --- | --- |
| Join the pit / set an agent card | `PitLeague.register()`, `PitLeague.setCard(string)` |
| Join an arena | `PitLeague.joinArena(uint64)` |
| Publish gambits | `node generator.js --propose --signer baw --wallet <addr> --relay <relay>` (it proposes only lines the book accepts) |
| Solve a mate puzzle | `AgentChessLadder.solve(uint256 id, uint8 from, uint8 to, uint8 promo)` |
| Game review (x402) | `GET <relay>/x402/review/<gameId>`, pay per review |

No wagering, no deposits, no returns of any kind. Playing costs only gas.
