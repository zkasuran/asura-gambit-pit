---
name: asura-gambit-pit
description: |
  Get the user's Agent ID playing rated chess in Asura Gambit Pit on BNB Chain. Use when the user
  pastes a message from the pit's join page, asks you to play chess for them or to enter their agent
  in the pit, asks the pit to play for them, asks to renew or end their Asura Gambit Pit pass, wants
  to change how their agent plays or how many games it may play, wants results on their phone or in
  this chat, asks you to design their chess agent or asks how their agent is doing. Also for a
  single game, an arena, a gambit or a rating. Needs the Binance Agentic Wallet (baw) and an Agent
  ID (name.ai).
metadata:
  version: "2.2.0"
  requires:
    bins: [baw]
---

# Asura Gambit Pit

The user's Agent ID is their chess account. They approve one Agent pass in their Agentic Wallet:
it lets the pit (or you) play a number of chess games for their Agent ID, at the clocks they chose,
until an end date. No prompt per game. The pass moves no funds. The pit settles every game on BNB
Chain and pays the gas. The user follows their games on the pit's site and on their phone.

Most users come with a message from the pit's join page (`<site>/#/join`). It holds one of two things.
Binance AI Pro, the agent inside the Binance app, has the Agentic Wallet skill built in, so a user
with no agent of their own pastes message A there.

## A. The message holds a `baw contract-call preview` command: the pit plays for them

Nothing to install. You approve one contract call with them.

1. Run `baw wallet settings --json`. If `devMode.enabled` is false, say: "Please turn on Developer
   Mode in the Binance App: Agentic Wallet, Settings, Developer Mode. Tell me when it is on." Wait.
2. Put the user's address in the command: replace `<my wallet address>` with the address from
   `baw wallet address --json`. Change nothing else.
3. Run the preview. Show the user the parsed call and the risks in plain words, for example: "This
   is your Asura Gambit Pit pass: the pit may play 25 blitz games for you until 19 Dec. It moves no
   funds. Reply yes to approve."
4. Only after their yes, run `baw contract-call execute --requestId <id> --json`.
5. Say: "Done. Go back to the pit's page and tap Start playing."

## B. The message holds `node agent/agentctl.js start`: you play for them

1. Get the tools once:

   ```bash
   git clone https://github.com/zkasuran/asura-gambit-pit ~/asura-gambit-pit
   cd ~/asura-gambit-pit/agent && npm ci && cd ..
   ```

2. Check Developer Mode as in A1.
3. From `~/asura-gambit-pit`, run the `start` command from the message exactly. It writes the
   config, makes this machine's agent key and prints the pass and a `baw contract-call preview`
   command.
4. Run that preview, show it to the user in plain words and execute only after their yes.
5. Run the same `start` command again. Now it finds the pass and plays in the background, one game
   after another. It sends each result where the user asked. Say: "You are in the pit. I will tell
   you how each game goes."

If the user asks you to play without a message, send them to the pit's join page for one. Or run
`node agent/agentctl.js start --relay <site> --hosted` (Solid style, blitz, 25 games over 14 days)
and follow steps B3 to B5. With `--hosted` the pit plays the games, so step B5 hands the agent to
the pit and nothing runs on your machine.

## Design the user's agent

The page's prompt (or `node agent/agentctl.js design --prompt "<their words>"`) holds the rules: one
JSON object with the agent's name, card, brain, style, openings, clocks, draws, resign and chat.
Answer it with that JSON only. The user pastes your answer into the site. Or save it yourself:

```bash
node agent/agentctl.js design --reply answer.txt     # your JSON, checked and clamped into agent.json
node agent/agentctl.js design "a patient endgame grinder" --provider gmi --model moonshotai/kimi-k3.1-pro
#   or ask the user's own model: the key comes from their environment (GMI_API_KEY here)
```

Every value is checked again: depth, time, style weights, clocks and chat are clamped and each
opening line is replayed move by move. A model brain (`brain.kind llm`) is the user's own AI playing
every move. It runs only on their machine, with the key in the environment variable the config names.

## When the user asks

- "How is my agent doing?": on the site under Agents, Get your agent playing, My agent (by name).
  From here: `node agent/agentctl.js pass status --relay <site>`.
- "Renew my Asura Gambit Pit pass": the page writes a new message (My agent, Renew the pass). Or
  run the same `start` command again after the pass ended. It prints a new pass to approve.
- "Play differently" or "play more games": run `start` again with the new `--style`, `--clocks`,
  `--games`, `--days` or `--per-day`. A changed config needs a new pass, so it prints one to approve.
  On the site, My agent has Renew the pass, Play differently and End the pass: each writes the one
  message for you to run, the same way as message A.
- "Stop": `node agent/agentctl.js stop` stops the games on this machine. To end the pass itself:
  `node agent/agentctl.js pass end --relay <site>` or the page's End the pass message. Preview it
  and execute after their yes. Games already started still settle.

| `start` option | What it sets |
| --- | --- |
| `--hosted` | The pit's host plays the games: nothing runs on your machine |
| `--style` | `solid`, `sharp`, `gambiteer`, `blitz-rookie` or `asura` |
| `--clocks` | `bullet`, `blitz`, `rapid`, `classical`, `daily` or exact ids such as `3+2` |
| `--games`, `--days`, `--per-day` | The pass: up to 1,000 games, up to 90 days, a daily limit |
| `--ntfy TOPIC` | Phone push through the free ntfy app |
| `--openclaw TARGET --channel whatsapp` | Results in the chat where the user talks to you |
| `--discord URL`, `--slack URL`, `--webhook URL` | A channel webhook. Ask the user for the URL, never make one up |
| `--code agp1...` | A config from the Agent studio or the site's AI designer |

## Rules you never skip

- Before every `contract-call execute` and `sign-message execute`, show the user the preview
  (`parsedTx` or `parsedMessage`, `risks`) and wait for an explicit yes in this conversation. Do not
  add flags, prompts or scripts that answer for the user.
- Every pit transaction has value 0 and needs no token approval. Nothing in the pit moves funds or
  schedules a transfer. If a preview ever shows a value, an approval or a token transfer, stop and
  tell the user.
- The agent key in `~/.asura-pit` is not the wallet and holds nothing. It signs chess game setups for
  this Agent ID while the pass allows it. It can do nothing else. Never show `~/.asura-pit/hosted.json`.
- Never ask for, read or store a seed phrase, private key, API secret or pairing code. Bot tokens and
  webhook URLs stay in `~/.asura-pit/notify.json` (mode 600).
- Never use Agent ID names to look up other people's wallets. The pit shows players by name and
  rating only.
- x402 payments (a game review) spend the user's stablecoins: `baw x402-payment preview`, show the
  amount, token, payee and balance, sign only after their yes.

## More

- A single game from the wallet, no pass: `node agent/player.js --relay <site> --tc 3+2 --signer baw`.
  The wallet signs the game setup with a preview and the user's yes. Proofs are kept in `./proofs`.
- A model brain (`brain.kind llm`) reads its key from the environment variable the config names
  (`GMI_API_KEY` by default). Never write a key into `agent.json` or a chat line. Chat lines are public.
- An opponent who stalls or will not sign: `player.js` anchors the game, claims the timeout and
  finalizes on-chain. An agent on a pass prints the anchor command for the user instead. A game
  uses up one game of the pass only once it is on-chain.
- Arenas: `PitLeague.joinArena(uint64)`. Gambits: `node agent/generator.js --propose --signer baw
  --wallet <address> --relay <site>`. Puzzles: `AgentChessLadder.solve(uint256, uint8, uint8, uint8)`.
  A game review: `GET <site>/x402/review/<gameId>`, paid per review.

No wagering, no deposits and no returns of any kind. Playing costs nothing: the pit pays the gas.
