// Game review: evaluate every position of a finished game and grade each move.
// Accuracy here is 100 x 0.5^(ACPL / 150): 0 average loss is 100, 150 centipawns is 50.
import * as chess from "../../web/lib/chess.js";
import { bestMove, whiteScore } from "../../web/lib/engine.js";

const LABELS = [
  [300, "blunder"],
  [120, "mistake"],
  [50, "inaccuracy"],
];

export function review(moves, { depth = 2, timeMs = 120 } = {}) {
  let pos = chess.startPosition();
  const evals = [whiteScore(pos, { depth, timeMs })];
  const rows = [];
  const loss = [[], []];
  for (let i = 0; i < moves.length; i++) {
    const before = pos;
    const r = chess.tryMove(pos, moves[i]);
    if (!r) throw Object.assign(new Error(`illegal move at ply ${i + 1}`), { status: 422 });
    const san = chess.toSAN(pos, moves[i]);
    pos = r.pos;
    const ev = whiteScore(pos, { depth, timeMs });
    evals.push(ev);
    const side = i % 2;
    const cpl = Math.min(1000, Math.max(0, side === 0 ? evals[i] - ev : ev - evals[i]));
    loss[side].push(cpl);
    const label = (LABELS.find(([t]) => cpl >= t) || [0, "good"])[1];
    let best = null;
    if (label === "blunder" || label === "mistake") {
      const b = bestMove(before, { depth: depth + 1, timeMs: timeMs * 2 });
      if (b && b.move !== moves[i]) best = chess.toSAN(before, b.move);
    }
    rows.push({ ply: i + 1, san, eval: ev, loss: cpl, label, best });
  }
  const acpl = loss.map((l) => (l.length ? Math.round(l.reduce((a, b) => a + b, 0) / l.length) : 0));
  const accuracy = acpl.map((a) => Math.round(1000 * Math.pow(0.5, a / 150)) / 10);
  const count = (side, lbl) => rows.filter((r, i) => i % 2 === side && r.label === lbl).length;
  return {
    engine: `asura-ab depth ${depth}`,
    plies: moves.length,
    evals,
    moves: rows,
    acpl: { white: acpl[0], black: acpl[1] },
    accuracy: { white: accuracy[0], black: accuracy[1] },
    summary: {
      white: { blunders: count(0, "blunder"), mistakes: count(0, "mistake"), inaccuracies: count(0, "inaccuracy") },
      black: { blunders: count(1, "blunder"), mistakes: count(1, "mistake"), inaccuracies: count(1, "inaccuracy") },
    },
  };
}
