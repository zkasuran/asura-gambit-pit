// What a client does once a game is on-chain (web/lib/dispute.js). Run: node --test web/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { GameSession } from "../lib/session.js";
import * as P from "../lib/protocol.js";
import * as chess from "../lib/chess.js";
import * as D from "../lib/dispute.js";

const ARENA = "0x3333333333333333333333333333333333333333";

async function pair() {
  const [w, b, ws, bs] = [P.newSessionKey(), P.newSessionKey(), P.newSessionKey(), P.newSessionKey()];
  const setup = {
    white: w.address, black: b.address, whiteSession: ws.address, blackSession: bs.address,
    baseSeconds: 60, incrementSeconds: 0, mode: 0, rated: true, arenaId: 0, gambitId: 0,
    createdAt: 1_800_000_000, nonce: P.randomNonce(),
  };
  const W = new GameSession({ setup, chainId: 56, arena: ARENA, me: 0, sessionKey: ws });
  const B = new GameSession({ setup, chainId: 56, arena: ARENA, me: 1, sessionKey: bs });
  const sw = await P.signDigest(w.priv, W.gameId);
  const sb = await P.signDigest(b.priv, W.gameId);
  for (const g of [W, B]) {
    g.addSetupSignature(0, sw);
    g.addSetupSignature(1, sb);
  }
  return { W, B, ws };
}

async function play(W, B, sans) {
  let t = 1000;
  for (const san of sans) {
    const mover = W.turn === 0 ? W : B;
    const other = mover === W ? B : W;
    const mv = chess.fromSAN(mover.position, san);
    mover.start(t);
    other.start(t);
    t += 500;
    const msg = await mover.makeMove(mv, t);
    t += 20;
    other.receiveMove(msg, t);
  }
}

// a game anchored by black at chain second 1000, white to move
const anchored = (over = {}) => ({
  state: D.STATE.ANCHORED, result: 0, reason: 0, mode: 0, anchorer: 2, accepted: false, rated: true,
  plies: 4, anchoredPlies: 4, baseSeconds: 60, incrementSeconds: 0, anchoredAt: 1000, turnStart: 1000,
  settledBlock: 0, clockWhite: 60000, clockBlack: 57000, head: "0x", anchoredHead: "0x", board: 0n, meta: 0n, ...over,
});

test("plan: contest first, then play on-chain, claim the flag, finalize", () => {
  const ev = { ply: 6, head: "0xaa", sig: "0xbb" };
  assert.equal(D.plan(anchored(), 0, 1010).kind, "move", "white answers the anchor on-chain");
  assert.equal(D.plan(anchored(), 0, 1010, ev).kind, "contest", "evidence beats playing on");
  assert.equal(D.plan(anchored({ accepted: true }), 0, 1010, ev).kind, "move", "no contest once the history was accepted");
  assert.equal(D.plan(anchored({ anchorer: 1 }), 0, 1010, ev).kind, "move", "only the opponent's anchor is contested");
  assert.equal(D.plan(anchored(), 0, 1000 + 1801, ev).kind, "wait", "contest closed and white is flagged");
  assert.equal(D.plan(anchored(), 1, 1060).kind, "wait", "black waits while white's 60 s run");
  assert.equal(D.plan(anchored(), 1, 1061).kind, "claimTimeout", "then claims the flag");
  assert.equal(D.plan(anchored({ state: D.STATE.PENDING }), 0, 1500).kind, "wait");
  assert.equal(D.plan(anchored({ state: D.STATE.PENDING }), 0, 2801).kind, "finalize");
  assert.equal(D.plan(anchored({ state: D.STATE.PENDING, accepted: true }), 0, 1001).kind, "finalize");
  assert.equal(D.plan(anchored({ state: D.STATE.SETTLED }), 0, 1001).kind, "done");
});

test("plan: a daily contest stays open for two days plus the move time", () => {
  const g = anchored({ mode: 1, baseSeconds: 86400 });
  const ev = { ply: 6, head: "0xaa", sig: "0xbb" };
  assert.equal(P.contestWindow(1, 86400), 3 * 86400);
  assert.equal(D.plan(g, 0, 1000 + 3 * 86400, ev).kind, "contest");
  assert.notEqual(D.plan(g, 0, 1000 + 3 * 86400 + 1, ev).kind, "contest");
  assert.equal(D.flagged(g, 1000 + 86400), false);
  assert.equal(D.flagged(g, 1000 + 86401), true);
});

test("findConflict catches an old position and a rewritten move, and ignores honest anchors", async () => {
  const { W, B, ws } = await pair();
  await play(W, B, ["e4", "e5", "Nf3", "Nc6"]);
  const t2 = P.transcriptHex(W.plies.slice(0, 2));
  const t4 = W.transcriptHex();
  // black anchors ply 2 although it signed ply 4
  const old = D.findConflict(W, t2, 1);
  assert.equal(old && old.ply, 4);
  assert.equal(old.head, W.heads[4]);
  // an honest anchor of the latest position has no conflict
  assert.equal(D.findConflict(W, t4, 1), null);
  // black takes back its last move: same length, different ply 4
  const pos3 = chess.replay(W.plies.slice(0, 3).map((p) => p.move)).pos;
  const rewritten = [...W.plies.slice(0, 3), { move: chess.fromSAN(pos3, "Nf6"), clock: W.plies[3].clock }];
  const re = D.findConflict(W, P.transcriptHex(rewritten), 1);
  assert.equal(re && re.ply, 4);
  // a head white signed itself is no evidence against black
  W.rememberHead(9, W.heads[4], await P.signDigest(ws.priv, P.headDigest(56, ARENA, W.gameId, 9, W.heads[4])));
  assert.equal(D.findConflict(W, t4, 1), null);
});

test("the anchored transcript comes from the local proof when the heads agree", async () => {
  const { W, B } = await pair();
  await play(W, B, ["d4", "d5", "c4"]);
  const g = anchored({ anchoredPlies: 2, anchoredHead: W.heads[2] });
  assert.equal(D.localAnchoredTranscript(W, g), P.transcriptHex(W.plies.slice(0, 2)));
  assert.equal(D.localAnchoredTranscript(W, { ...g, anchoredHead: W.heads[1] }), null);
  assert.equal(D.localAnchoredTranscript(W, { ...g, anchoredPlies: 5 }), null);
});

test("gameFromChain reads PitArena.gameOf by field position", () => {
  const raw = new Array(29).fill(0n);
  raw[0] = 1n; raw[4] = 2n; raw[5] = true; raw[8] = 7n; raw[9] = 6n; raw[19] = 59000n; raw[25] = "0xAB"; raw[28] = 1n;
  const g = D.gameFromChain(raw);
  assert.equal(g.state, 1);
  assert.equal(g.anchorer, 2);
  assert.equal(g.accepted, true);
  assert.equal(g.plies, 7);
  assert.equal(g.anchoredPlies, 6);
  assert.equal(g.clockWhite, 59000);
  assert.equal(g.head, "0xab");
  assert.equal(D.sideToMove(g), 1);
});
