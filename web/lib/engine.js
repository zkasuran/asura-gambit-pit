// A small clean-room chess engine for trainer bots, the reference player agent and game review.
// Negamax alpha-beta with quiescence, iterative deepening, MVV-LVA ordering and killer moves.
// The evaluation is generated from simple principles (material, centralisation, pawn advance,
// development, king shelter, pawn structure), and a style reweights it.
import { tryMove, legalMoves, inCheck, positionKey, fromOf, toOf, promoOf } from "./chess.js";

const VAL = [0, 100, 320, 330, 500, 900, 0, 0];
const MATE = 100000;

function centre(s) {
  const r = s >> 3;
  const f = s & 7;
  const dr = Math.min(Math.abs(r - 3), Math.abs(r - 4));
  const df = Math.min(Math.abs(f - 3), Math.abs(f - 4));
  return 3 - Math.max(dr, df); // 3 in the centre, 0 on the rim
}

// Piece-square tables from white's point of view, built from rules rather than copied numbers.
const PST = (() => {
  const t = { 1: [], 2: [], 3: [], 4: [], 5: [], 6: [], 7: [] }; // 7 = king endgame
  for (let s = 0; s < 64; s++) {
    const r = s >> 3;
    const f = s & 7;
    const c = centre(s);
    t[1][s] = r === 0 || r === 7 ? 0 : (r - 1) * 6 + (f >= 2 && f <= 5 ? c * 6 : 0) - (r === 1 && (f === 3 || f === 4) ? 10 : 0);
    t[2][s] = c * 12 - (c === 0 ? 20 : 0);
    t[3][s] = c * 6 - (r === 0 ? 8 : 0);
    t[4][s] = (r === 6 ? 15 : 0) + (f === 3 || f === 4 ? 4 : 0);
    t[5][s] = c * 3;
    t[6][s] = r === 0 ? (f === 6 || f === 1 ? 25 : f === 2 ? 10 : f === 4 ? 0 : -5) : -12 * r;
    t[7][s] = c * 12;
  }
  return t;
})();

export const STYLES = {
  solid: { material: 1, position: 1, structure: 1, development: 1, attack: 0.5 },
  sharp: { material: 1, position: 1.1, structure: 0.6, development: 1.2, attack: 1.6 },
  gambit: { material: 0.85, position: 1.2, structure: 0.5, development: 1.8, attack: 1.4 },
};

/// Static evaluation in centipawns from the side to move's point of view.
export function evaluate(pos, style = STYLES.solid) {
  let mat = 0;
  let positional = 0;
  let nonPawn = 0;
  const pawnsOnFile = [new Array(8).fill(0), new Array(8).fill(0)];
  const bishops = [0, 0];
  for (let s = 0; s < 64; s++) {
    const p = pos.sq[s];
    if (!p) continue;
    const t = p & 7;
    if (t !== 1 && t !== 6) nonPawn += VAL[t];
    if (t === 1) pawnsOnFile[p >> 3][s & 7]++;
    if (t === 3) bishops[p >> 3]++;
  }
  const endgame = nonPawn <= 2600;
  let dev = 0;
  let structure = 0;
  let attack = 0;
  const kings = [pos.wk, pos.bk];
  for (let s = 0; s < 64; s++) {
    const p = pos.sq[s];
    if (!p) continue;
    const t = p & 7;
    const black = p >> 3;
    const sign = black ? -1 : 1;
    const ps = black ? s ^ 56 : s; // mirror ranks for black
    mat += sign * VAL[t];
    positional += sign * (t === 6 && endgame ? PST[7][ps] : PST[t][ps]);
    if ((t === 2 || t === 3) && (ps >> 3) === 0) dev -= sign * 12; // undeveloped minor piece
    if (t === 4) {
      const f = s & 7;
      if (pawnsOnFile[black][f] === 0) structure += sign * (pawnsOnFile[black ^ 1][f] === 0 ? 20 : 10);
    }
    if (t >= 2 && t <= 5) {
      const k = kings[black ^ 1];
      const d = Math.max(Math.abs((k >> 3) - (s >> 3)), Math.abs((k & 7) - (s & 7)));
      if (d <= 2) attack += sign * (t === 5 ? 18 : 9);
    }
  }
  for (const side of [0, 1]) {
    const sign = side ? -1 : 1;
    for (let f = 0; f < 8; f++) {
      const n = pawnsOnFile[side][f];
      if (n > 1) structure -= sign * 12 * (n - 1);
      if (n && !(f > 0 && pawnsOnFile[side][f - 1]) && !(f < 7 && pawnsOnFile[side][f + 1])) structure -= sign * 10;
    }
    if (bishops[side] >= 2) structure += sign * 30;
    if (!endgame) {
      // king shelter: own pawns in front of the king
      const k = kings[side];
      const kr = k >> 3;
      const kf = k & 7;
      const front = side ? kr - 1 : kr + 1;
      if (front >= 0 && front < 8) {
        for (let df = -1; df <= 1; df++) {
          const f = kf + df;
          if (f < 0 || f > 7) continue;
          if (pos.sq[front * 8 + f] === (side ? 9 : 1)) positional += sign * 8;
        }
      }
    }
  }
  const score =
    style.material * mat + style.position * positional + style.structure * structure + style.development * dev + style.attack * attack;
  return pos.side ? -Math.round(score) : Math.round(score);
}

function orderMoves(pos, moves, killers, ply) {
  const scored = moves.map((mv) => {
    const victim = pos.sq[toOf(mv)] & 7;
    const attacker = pos.sq[fromOf(mv)] & 7;
    let k = 0;
    if (victim) k = 10000 + VAL[victim] * 10 - VAL[attacker];
    else if (promoOf(mv)) k = 9000 + VAL[promoOf(mv)];
    else if (killers[ply] && killers[ply].includes(mv)) k = 8000;
    return [k, mv];
  });
  scored.sort((a, b) => b[0] - a[0]);
  return scored.map((x) => x[1]);
}

class Search {
  constructor(opts) {
    this.style = opts.style || STYLES.solid;
    this.deadline = opts.deadline;
    this.nodes = 0;
    this.killers = [];
    this.stopped = false;
    this.seen = new Map(opts.history || []); // positionKey -> count, for repetition awareness
  }

  timeUp() {
    if ((this.nodes & 1023) === 0 && Date.now() > this.deadline) this.stopped = true;
    return this.stopped;
  }

  quiesce(pos, alpha, beta, depth) {
    this.nodes++;
    if (this.timeUp()) return 0;
    const stand = evaluate(pos, this.style);
    if (stand >= beta) return beta;
    if (alpha < stand) alpha = stand;
    if (depth > 6) return alpha;
    const caps = legalMoves(pos).filter((mv) => pos.sq[toOf(mv)] !== 0 || promoOf(mv) === 5);
    for (const mv of orderMoves(pos, caps, [], 0)) {
      const next = tryMove(pos, mv).pos;
      const score = -this.quiesce(next, -beta, -alpha, depth + 1);
      if (this.stopped) return 0;
      if (score >= beta) return beta;
      if (score > alpha) alpha = score;
    }
    return alpha;
  }

  negamax(pos, depth, alpha, beta, ply) {
    this.nodes++;
    if (this.timeUp()) return 0;
    const key = positionKey(pos);
    if (ply > 0 && (this.seen.get(key) || 0) >= 1) return 0; // repetition counts as a draw
    if (pos.halfmove >= 100) return 0;
    const moves = legalMoves(pos);
    if (moves.length === 0) return inCheck(pos) ? -MATE + ply : 0;
    if (depth <= 0) return this.quiesce(pos, alpha, beta, 0);
    this.seen.set(key, (this.seen.get(key) || 0) + 1);
    let best = -Infinity;
    for (const mv of orderMoves(pos, moves, this.killers, ply)) {
      const next = tryMove(pos, mv).pos;
      const ext = inCheck(next) ? 1 : 0;
      const score = -this.negamax(next, depth - 1 + (ply < 6 ? ext : 0), -beta, -alpha, ply + 1);
      if (this.stopped) break;
      if (score > best) best = score;
      if (score > alpha) alpha = score;
      if (alpha >= beta) {
        if (!pos.sq[toOf(mv)]) {
          this.killers[ply] = [mv, ...(this.killers[ply] || [])].slice(0, 2);
        }
        break;
      }
    }
    this.seen.set(key, this.seen.get(key) - 1);
    return best;
  }
}

/// Pick a move. Options: depth (max), timeMs, style ("solid" | "sharp" | "gambit"),
/// noise (centipawns of randomness at the root, for weaker trainer levels), history (Map of
/// positionKey -> count for positions already played, so the bot avoids pointless repetition).
export function bestMove(pos, opts = {}) {
  const style = typeof opts.style === "string" ? STYLES[opts.style] || STYLES.solid : opts.style || STYLES.solid;
  const maxDepth = opts.depth || 4;
  const timeMs = opts.timeMs || 1500;
  const noise = opts.noise || 0;
  const rand = opts.random || Math.random;
  const root = legalMoves(pos);
  if (root.length === 0) return null;
  const s = new Search({ style, deadline: Date.now() + timeMs, history: opts.history });
  let scores = new Map(root.map((m) => [m, 0]));
  let order = orderMoves(pos, root, [], 0);
  let reached = 0;
  for (let d = 1; d <= maxDepth; d++) {
    const cur = new Map();
    let alpha = -Infinity;
    for (const mv of order) {
      const next = tryMove(pos, mv).pos;
      const v = -s.negamax(next, d - 1, -Infinity, noise ? Infinity : -alpha, 1);
      if (s.stopped) break;
      cur.set(mv, v);
      if (v > alpha) alpha = v;
    }
    if (s.stopped && cur.size < order.length) {
      if (cur.size) for (const [m, v] of cur) scores.set(m, v);
      break;
    }
    scores = cur;
    reached = d;
    order = [...order].sort((a, b) => scores.get(b) - scores.get(a));
    if (Math.abs(scores.get(order[0])) > MATE - 100) break;
  }
  let pick = order[0];
  let best = scores.get(pick);
  if (noise > 0) {
    const jittered = order.map((m) => [m, scores.get(m) + (rand() * 2 - 1) * noise]);
    jittered.sort((a, b) => b[1] - a[1]);
    pick = jittered[0][0];
    best = scores.get(pick);
  }
  return { move: pick, score: best, depth: reached, nodes: s.nodes };
}

/// Trainer levels for the "versus trainer" format.
export const LEVELS = [
  { level: 1, name: "Pawn", depth: 1, timeMs: 200, noise: 250 },
  { level: 2, name: "Knight", depth: 2, timeMs: 400, noise: 120 },
  { level: 3, name: "Bishop", depth: 3, timeMs: 700, noise: 50 },
  { level: 4, name: "Rook", depth: 4, timeMs: 1200, noise: 15 },
  { level: 5, name: "Asura", depth: 5, timeMs: 2500, noise: 0 },
];

/// Score in centipawns from white's point of view (mate scores clamped to +-10000).
export function whiteScore(pos, opts = {}) {
  const r = bestMove(pos, { depth: opts.depth || 3, timeMs: opts.timeMs || 400, style: "solid" });
  if (!r) return inCheck(pos) ? (pos.side ? 10000 : -10000) : 0;
  const v = Math.max(-10000, Math.min(10000, r.score));
  return pos.side ? -v : v;
}
