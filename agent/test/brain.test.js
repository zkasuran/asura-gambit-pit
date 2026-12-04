// The agent brain: opening lines from the Agent studio, then the built-in search.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import * as chess from "../../web/lib/chess.js";
import * as AC from "../../web/lib/agentconfig.js";
import { createBrain } from "../lib/brain.js";

const after = (ucis) => {
  let pos = chess.startPosition();
  for (const u of ucis) pos = chess.tryMove(pos, chess.fromUCI(pos, u)).pos;
  return pos;
};
const quick = (openings) => AC.normalize({ brain: { depth: 1, timeMs: 30, noise: 0 }, openings });

test("an opening line is followed for both colours while the game matches it", async () => {
  const brain = createBrain(quick({ white: ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4"], black: ["e2e4", "e7e5", "g1f3", "b8c6"] }));
  for (const [played, want] of [[[], "e2e4"], [["e2e4", "e7e5"], "g1f3"], [["e2e4", "e7e5", "g1f3", "b8c6"], "f1c4"], [["e2e4"], "e7e5"], [["e2e4", "e7e5", "g1f3"], "b8c6"]]) {
    const r = await brain.choose(after(played), { budgetMs: 30, played });
    assert.equal(r.from, "opening", played.join(" "));
    assert.equal(chess.toUCI(r.move), want, played.join(" "));
  }
});

test("the book is left when the opponent leaves the line, and the search answers", async () => {
  const brain = createBrain(quick({ white: ["e2e4", "e7e5", "g1f3"], black: [] }));
  const played = ["e2e4", "c7c5"];
  const r = await brain.choose(after(played), { budgetMs: 30, played });
  assert.equal(r.from, "builtin");
  assert.ok(chess.tryMove(after(played), r.move), "a legal move");
});

test("without the game so far (a move on-chain mid-game) the book is not used", async () => {
  const brain = createBrain(quick({ white: ["e2e4"], black: [] }));
  const r = await brain.choose(chess.startPosition(), { budgetMs: 30 });
  assert.equal(r.from, "builtin");
});

test("a UCI engine process picks the move: uci, isready, position and go", async () => {
  const engine = fileURLToPath(new URL("./fixtures/scripted-uci.mjs", import.meta.url));
  const cfg = AC.normalize({ brain: { kind: "uci", depth: 1, timeMs: 30, uci: { command: `"${process.execPath}" "${engine}"`, movetimeMs: 50 } } });
  const brain = createBrain(cfg);
  try {
    for (const played of [[], ["e2e4", "e7e5"]]) {
      const pos = after(played);
      const r = await brain.choose(pos, { budgetMs: 500, played });
      const legal = chess.legalMoves(pos);
      assert.equal(r.from, "uci", played.join(" "));
      assert.equal(chess.toUCI(r.move), chess.toUCI(legal[legal.length - 1]), "the engine's bestmove is played");
    }
  } finally {
    brain.close();
  }
});

test("a UCI command that does not start hands the move to the built-in search", async () => {
  const logs = [];
  const brain = createBrain(AC.normalize({ brain: { kind: "uci", depth: 1, timeMs: 30, uci: { command: "no-such-engine-binary-here", movetimeMs: 50 } } }), { log: (m) => logs.push(m) });
  const r = await brain.choose(chess.startPosition(), { budgetMs: 200, played: [] });
  brain.close();
  assert.equal(r.from, "builtin");
  assert.ok(chess.tryMove(chess.startPosition(), r.move), "a legal move");
  assert.ok(logs.some((l) => /UCI engine failed/.test(l)), logs.join(" | "));
});
