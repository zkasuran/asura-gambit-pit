// The pit's host searches on a thread pool: the same moves as the built-in search, the clock
// respected, and the main thread free while hosted agents think.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as chess from "../../web/lib/chess.js";
import { bestMove } from "../../web/lib/engine.js";
import * as AC from "../../web/lib/agentconfig.js";
import { createSearchPool } from "../lib/searchPool.js";
import { createBrain } from "../lib/brain.js";

const pool = createSearchPool({ size: 2 });
after(() => pool.close());

const MIDDLEGAME = "r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 7";

test("a pooled search finds the move the built-in search finds", async () => {
  for (const fen of [MIDDLEGAME, "6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1"]) {
    const pos = chess.fromFEN(fen);
    const here = bestMove(pos, { depth: 2, timeMs: 5000, noise: 0 });
    const there = await pool.bestMove(pos, { depth: 2, timeMs: 5000, noise: 0, history: new Map() });
    assert.equal(chess.toUCI(there.move), chess.toUCI(here.move), fen);
  }
});

test("a queued search gets only the time left on its budget", async () => {
  const pos = chess.fromFEN(MIDDLEGAME);
  const t = Date.now();
  // four deep searches on two threads, each allowed 150 ms from the call
  const all = await Promise.all([0, 1, 2, 3].map(() => pool.bestMove(pos, { depth: 8, timeMs: 150, noise: 0 })));
  const took = Date.now() - t;
  assert.ok(all.every((r) => r && chess.tryMove(pos, r.move)), "every search returns a legal move");
  assert.ok(took < 600, `four 150 ms searches on two threads took ${took} ms`);
});

test("the main thread keeps running while the pool thinks", async () => {
  const pos = chess.fromFEN(MIDDLEGAME);
  let ticks = 0;
  let worst = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    worst = Math.max(worst, now - last);
    last = now;
    ticks += 1;
  }, 10);
  await pool.bestMove(pos, { depth: 8, timeMs: 400, noise: 0 });
  clearInterval(timer);
  assert.ok(ticks >= 20, `${ticks} timer ticks during a 400 ms search`);
  assert.ok(worst < 100, `the longest pause of the main thread was ${worst} ms`);
});

test("a brain on the pool plays its opening line, then searches there, and evaluates", async () => {
  const cfg = AC.normalize({ brain: { depth: 2, timeMs: 200, noise: 0 }, openings: { white: ["e2e4", "e7e5", "g1f3"], black: [] } });
  const brain = createBrain(cfg, { search: pool.bestMove });
  const start = chess.startPosition();
  const first = await brain.choose(start, { budgetMs: 500, played: [] });
  assert.equal(first.from, "opening");
  assert.equal(chess.toUCI(first.move), "e2e4");
  const mid = chess.fromFEN(MIDDLEGAME);
  const r = await brain.choose(mid, { budgetMs: 300, history: new Map() });
  assert.equal(r.from, "builtin");
  assert.ok(chess.tryMove(mid, r.move));
  assert.equal(typeof (await brain.evaluate(mid, new Map())), "number");
});
