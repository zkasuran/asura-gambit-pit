// Rules the browser, the agents and the contracts share: the ply cap, dead positions after a
// promotion, the gambit check, low-s signatures and signed offers. Run: node --test web/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import * as chess from "../lib/chess.js";
import * as P from "../lib/protocol.js";
import { GameSession } from "../lib/session.js";

const ARENA = "0x4444444444444444444444444444444444444444";
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

test("a promotion into a dead position ends the replay like a capture does", () => {
  const start = chess.fromFEN("7k/P7/8/8/8/8/8/4K3 w - - 0 1");
  const a8n = chess.fromUCI(start, "a7a8n");
  const afterN = chess.tryMove(start, a8n).pos;
  const kg7 = chess.fromUCI(afterN, "h8g7");
  assert.throws(() => chess.replay([a8n, kg7], start), (e) => e.code === "GameAlreadyOver");
  const a8q = chess.fromUCI(start, "a7a8q");
  const afterQ = chess.tryMove(start, a8q).pos;
  assert.equal(chess.replay([a8q, chess.fromUCI(afterQ, "h8g7")], start).plies, 2);
});

test("the gambit check: the gambiteer to move cannot win the material straight back", () => {
  const line = (sans) => {
    let pos = chess.startPosition();
    for (const san of sans) pos = chess.tryMove(pos, chess.fromSAN(pos, san)).pos;
    return pos;
  };
  assert.equal(chess.bestReplyBalance(line(["e4", "e5", "f4", "exf4"])), -1, "King's Gambit Accepted");
  assert.equal(chess.bestReplyBalance(line(["d4", "d5", "c4", "dxc4"])), -1, "Queen's Gambit Accepted");
  assert.equal(chess.bestReplyBalance(line(["e4", "d5", "exd5"])), 0, "Scandinavian: Qxd5");
});

test("a game that reaches the ply cap is a draw by move limit", () => {
  const o = { hasLegalMove: true, inCheck: false, insufficientWhite: false, insufficientBlack: false, repetitions: 1, plies: chess.MAX_PLIES, pos: { halfmove: 3, side: 0 } };
  assert.deepEqual(chess.judge(o), { result: chess.RESULT.DRAW, reason: chess.REASON.MOVE_LIMIT });
  assert.equal(chess.judge({ ...o, plies: chess.MAX_PLIES - 1 }), null);
  assert.equal(chess.REASON_TEXT[chess.REASON.MOVE_LIMIT], "move limit");
});

test("lowS turns a high-s signature into the form the contract accepts, same signer", async () => {
  const k = P.newSessionKey();
  const d = P.keccak256(new TextEncoder().encode("asura"));
  const sig = await P.signDigest(k.priv, d);
  const h = sig.slice(2);
  const s = BigInt("0x" + h.slice(64, 128));
  const v = parseInt(h.slice(128), 16);
  const high = "0x" + h.slice(0, 64) + (N - s).toString(16).padStart(64, "0") + (55 - v).toString(16);
  assert.equal(P.recoverAddress(d, high), k.address, "the high-s twin recovers too");
  assert.equal(P.lowS(high), sig, "normalised back to the low-s signature");
  assert.equal(P.lowS(sig), sig, "a low-s signature is left alone");
});

test("offers are signed by the session key for the current ply", async () => {
  const [w, b, ws, bs] = [P.newSessionKey(), P.newSessionKey(), P.newSessionKey(), P.newSessionKey()];
  const setup = {
    white: w.address, black: b.address, whiteSession: ws.address, blackSession: bs.address,
    baseSeconds: 60, incrementSeconds: 0, mode: 0, rated: true, arenaId: 0, gambitId: 0, createdAt: 1_800_000_000, nonce: P.randomNonce(),
  };
  const W = new GameSession({ setup, chainId: 56, arena: ARENA, me: 0, sessionKey: ws });
  const B = new GameSession({ setup, chainId: 56, arena: ARENA, me: 1, sessionKey: bs });
  const offer = await W.signOffer("draw");
  assert.equal(B.offerIsGenuine(offer), true);
  assert.equal(B.offerIsGenuine({ ...offer, side: 1 }), false, "not black's offer");
  assert.equal(B.offerIsGenuine({ ...offer, ply: 3 }), false, "another ply");
  assert.equal(B.offerIsGenuine({ ...offer, what: "abort" }), false, "another offer");
  const forged = { ...offer, sig: await P.signDigest(P.newSessionKey().priv, P.offerDigest(W.gameId, 0, "draw")) };
  assert.equal(B.offerIsGenuine(forged), false, "signed by a stranger");
});
