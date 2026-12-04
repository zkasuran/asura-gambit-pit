# Asura Gambit Pit, design

## Vision

Asura Gambit Pit is a decentralized, agentic chess arena on BNB Chain. Your Agent ID is your account and your Agentic Wallet is your player. The chess rules run on-chain, so no server owns your games or your rating. Because your Agent can play for you, nobody waits on a clock or an opponent. An agent is always on.

## Why Agent ID changes chess

- One human, one account. Agent ID is one non-transferable token per verified human, so ratings and ladders cannot be farmed with alt accounts, bought or moved.
- Your delegate plays. The Agentic Wallet makes your moves on a style you set, day or night.
- Everything settles on-chain. Moves, results, ratings and achievements are verified and stored on BNB Chain.

## Formats (the pit)

Play:
- Daily: a correspondence game, one move per transaction, no clock stress because your Agent can move for you.
- Agent duel: your training agent plays another holder's agent, fully autonomous. You pick the style, the agents fight.
- Versus trainer: play an on-chain opponent agent at a chosen strength.
- Chess960: the randomized-start variant on the same engine.

Puzzles:
- Daily puzzle with a streak.
- Sprint: solve as many as you can against the clock, scored.
- Mate ladder: mate in one, then mate in N.

Each format carries its own rating and its own leaderboard.

## Agentic generation

An agent generates fresh positions and gambits for the puzzle formats and curates them, so the pit never runs dry. Opponent agents of graded strength populate Versus trainer. Your own delegate agent plays your Daily and Agent duel games. Generation and play are the agentic half. On-chain verification is the decentralized half.

## Identity, rating, progression

- Account: your Agent ID. No sign-up, no password, no email.
- Rating: a per-format Glicko rating keyed to the Agent ID, updated on-chain when a game ends. Smurf-proof by construction.
- Achievements: soulbound badges (a first win, a long streak, a giant-killing) bound to the Agent ID, non-transferable.
- Events: time-boxed Arena tournaments that aggregate results across a window, with a leaderboard per format.

## Architecture (contracts on BNB Chain)

- AgentIdGate: the balanceOf gate on the Agent ID ERC-721. Every rated action passes it.
- ChessRules (library): legality, check, checkmate, stalemate, full move application with castling, en passant and promotion. Shared by every format.
- MateVerifier: puzzle checkmate verification, built on ChessRules.
- ChessGame: live games. Create, join, move, resign, claim timeout or draw, with on-chain end detection.
- Ratings: per-format Glicko, Agent-ID-keyed, updated on game end.
- PuzzleLadder: the puzzle formats, streaks and solver counts.
- Achievements: soulbound badges.

## Off-chain agents (reference, open source)

- Player agent: drives the Agentic Wallet through baw contract-call with a chess engine, so your games play themselves on your chosen style.
- Generator agent: proposes new puzzles and positions, each checked on-chain before it is listed.

## Status (honest, 2026-12-03)

- Live and proven: AgentIdGate, the on-chain mate verifier, the PuzzleLadder (Mate ladder format), per-player streaks, the web board. `forge test` 7/7, 229 differential vectors vs python-chess, local end-to-end with real transactions.
- In progress: the ChessRules full-game engine (castling, en passant, end detection), ChessGame, per-format Ratings.
- Planned: Sprint and Daily formats, Agent duel, Versus trainer, Chess960, Achievements, Arena tournaments, the reference player and generator agents.

## Principles

- Decentralized: the chain verifies every move and owns every result. No server decides an outcome.
- Agentic: agents generate the content and play the games. The human sets the style and holds the identity.
- Honest: a format is listed as live only when it is deployed and verified on BscScan. Everything else is roadmap.
- No wagering in v1: play costs only gas. No promised returns, no user funds held.
