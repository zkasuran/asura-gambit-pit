import { test } from "node:test";
import assert from "node:assert/strict";
import * as chess from "../lib/chess.js";
import { bestMove, LEVELS, whiteScore } from "../lib/engine.js";

const san = (fen, opts) => {
  const pos = chess.fromFEN(fen);
  const r = bestMove(pos, opts);
  return chess.toSAN(pos, r.move);
};

test("finds mate in one", () => {
  assert.equal(san("6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1", { depth: 2, timeMs: 2000 }), "Ra8#");
  assert.equal(san("r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5Q2/PPPP1PPP/RNB1K1NR w KQkq - 4 4", { depth: 2, timeMs: 2000 }), "Qxf7#");
});

test("takes a free queen and does not hang its own", () => {
  assert.equal(san("4k3/8/8/3q4/8/8/3R4/4K3 w - - 0 1", { depth: 3, timeMs: 2000 }), "Rxd5");
  const pos = chess.fromFEN("4k3/8/8/8/8/2n5/8/3QK3 w - - 0 1");
  const r = bestMove(pos, { depth: 3, timeMs: 2000 });
  const next = chess.tryMove(pos, r.move).pos;
  assert.ok(whiteScore(next, { depth: 2 }) > 400, "white stays a queen up");
});

test("bot vs bot plays a legal game to a result or 120 plies", () => {
  let pos = chess.startPosition();
  const moves = [];
  const history = new Map([[chess.positionKey(pos), 1]]);
  for (let i = 0; i < 120; i++) {
    const lvl = LEVELS[i % 2 ? 1 : 2];
    const r = bestMove(pos, { depth: lvl.depth, timeMs: 60, noise: lvl.noise, history, style: i % 2 ? "gambit" : "solid" });
    if (!r) break;
    assert.ok(chess.isLegal(pos, r.move));
    moves.push(r.move);
    pos = chess.tryMove(pos, r.move).pos;
    const k = chess.positionKey(pos);
    history.set(k, (history.get(k) || 0) + 1);
    const o = chess.replay(moves);
    if (chess.judge(o)) break;
  }
  assert.ok(moves.length > 10);
});
