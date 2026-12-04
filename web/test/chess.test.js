// Differential test of web/lib/chess.js against the python-chess vectors that ChessEngine.sol
// also passes (contracts/test/vectors/engine.json). Run: node --test web/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as chess from "../lib/chess.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const V = JSON.parse(readFileSync(here + "../../contracts/test/vectors/engine.json", "utf8"));

function perft(pos, depth) {
  const moves = chess.legalMoves(pos);
  if (depth === 1) return moves.length;
  let n = 0;
  for (const mv of moves) n += perft(chess.tryMove(pos, mv).pos, depth - 1);
  return n;
}

test("start position encodes like the contract constants", () => {
  const e = chess.encode(chess.startPosition());
  assert.equal(BigInt(e.board), BigInt(V.perft[0].board));
  assert.equal(BigInt(e.meta), BigInt(V.perft[0].meta));
});

test("perft counts match python-chess", () => {
  for (const p of V.perft) {
    const pos = chess.decode(p.board, p.meta);
    p.counts.forEach((want, d) => assert.equal(perft(pos, d + 1), want, `${p.name} depth ${d + 1}`));
  }
});

test("exhaustive legality matches python-chess in edge positions", () => {
  for (const l of V.legality) {
    const pos = chess.decode(l.board, l.meta);
    const accepted = [];
    for (let from = 0; from < 64; from++) {
      const p = pos.sq[from];
      if (!p || p >> 3 !== pos.side) continue;
      for (let to = 0; to < 64; to++) {
        for (const promo of [0, 1, 2, 3, 4, 5, 6, 7]) {
          const mv = chess.moveOf(from, to, promo);
          if (chess.isLegal(pos, mv)) accepted.push(mv);
        }
        assert.equal(chess.isLegal(pos, chess.moveOf(from, to) | (1 << 15)), false, "bit 15 must be refused");
      }
    }
    accepted.sort((a, b) => a - b);
    assert.deepEqual(accepted, l.moves, l.name);
    assert.deepEqual([...chess.legalMoves(pos)].sort((a, b) => a - b), l.moves, `${l.name} (generator)`);
  }
});

test("complete random games end in the same state as python-chess", () => {
  for (const g of V.games) {
    const moves = chess.unpackMoves(g.moves);
    const o = chess.replay(moves);
    const e = chess.encode(o.pos);
    assert.equal(o.plies, g.plies);
    assert.equal(BigInt(e.board), BigInt(g.board), `board (${g.reason})`);
    assert.equal(BigInt(e.meta), BigInt(g.meta), `meta (${g.reason})`);
    assert.equal(o.inCheck, g.inCheck);
    assert.equal(o.hasLegalMove, g.hasLegalMove);
    assert.equal(o.insufficientWhite, g.insufficientWhite);
    assert.equal(o.insufficientBlack, g.insufficientBlack);
    assert.equal(o.repetitions, g.repetitions, `repetitions (${g.reason})`);
    const verdict = chess.judge(o);
    const want = {
      checkmate: chess.REASON.CHECKMATE,
      stalemate: chess.REASON.STALEMATE,
      insufficient_material: chess.REASON.INSUFFICIENT,
      seventyfive_moves: chess.REASON.SEVENTYFIVE_MOVES,
      fivefold_repetition: chess.REASON.FIVEFOLD,
    }[g.reason];
    assert.equal(verdict ? verdict.reason : undefined, want, `verdict for ${g.reason}`);
  }
});

test("moves after an automatic end are refused", () => {
  for (const g of V.overrun) {
    assert.throws(() => chess.replay(chess.unpackMoves(g.moves)), (e) => e.code === "GameAlreadyOver");
  }
});

test("SAN, UCI and FEN round trips", () => {
  const sans = ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "O-O", "Be7"];
  let pos = chess.startPosition();
  const moves = [];
  for (const san of sans) {
    const mv = chess.fromSAN(pos, san);
    assert.ok(mv !== null, san);
    assert.equal(chess.toSAN(pos, mv), san);
    assert.equal(chess.fromUCI(pos, chess.toUCI(mv)), mv);
    moves.push(mv);
    pos = chess.tryMove(pos, mv).pos;
  }
  // FEN confirmed with python-chess 1.11.2
  assert.equal(chess.toFEN(pos), "r1bqk2r/1pppbppp/p1n2n2/4p3/B3P3/5N2/PPPP1PPP/RNBQ1RK1 w kq - 4 6");
  assert.deepEqual(chess.sanLine(moves), sans);
  assert.equal(chess.pgn(moves, { Result: "*" }), '[Result "*"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 *\n');
  const mate = ["f3", "e5", "g4", "Qh4#"];
  pos = chess.startPosition();
  for (const san of mate) {
    const mv = chess.fromSAN(pos, san);
    assert.equal(chess.toSAN(pos, mv), san);
    pos = chess.tryMove(pos, mv).pos;
  }
  assert.equal(chess.judge(chess.replay(chess.unpackMoves(chess.packMoves(
    mate.reduce((acc, san) => {
      acc.list.push(chess.fromSAN(acc.pos, san));
      acc.pos = chess.tryMove(acc.pos, acc.list[acc.list.length - 1]).pos;
      return acc;
    }, { pos: chess.startPosition(), list: [] }).list,
  )))).result, chess.RESULT.BLACK_WINS);
});
