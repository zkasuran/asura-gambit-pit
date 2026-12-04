#!/usr/bin/env node
// A scripted UCI engine for the brain tests: it speaks the UCI handshake and answers every
// "go" with the last legal move of the position, so a test knows which move to expect.
import { createInterface } from "node:readline";
import * as chess from "../../../web/lib/chess.js";

let pos = chess.startPosition();
const say = (line) => process.stdout.write(line + "\n");
createInterface({ input: process.stdin }).on("line", (raw) => {
  const line = raw.trim();
  if (line === "uci") say("id name Scripted\nuciok");
  else if (line === "isready") say("readyok");
  else if (line.startsWith("position fen ")) pos = chess.fromFEN(line.slice("position fen ".length));
  else if (line.startsWith("go")) {
    const legal = chess.legalMoves(pos);
    say("info depth 1 score cp 0");
    say("bestmove " + (legal.length ? chess.toUCI(legal[legal.length - 1]) : "0000"));
  } else if (line === "quit") process.exit(0);
});
