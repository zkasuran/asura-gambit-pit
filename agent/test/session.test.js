import { test } from "node:test";
import assert from "node:assert/strict";
import { Wallet } from "ethers";
import { GameSession } from "../../web/lib/session.js";
import * as P from "../../web/lib/protocol.js";
import * as chess from "../../web/lib/chess.js";

const ARENA = "0x2222222222222222222222222222222222222222";

async function pair(base = 60, inc = 1) {
  const w = Wallet.createRandom();
  const b = Wallet.createRandom();
  const ws = P.newSessionKey();
  const bs = P.newSessionKey();
  const setup = {
    white: w.address, black: b.address, whiteSession: ws.address, blackSession: bs.address,
    baseSeconds: base, incrementSeconds: inc, mode: 0, rated: true, arenaId: 0, gambitId: 0,
    createdAt: 1_800_000_000, nonce: P.randomNonce(),
  };
  const W = new GameSession({ setup, chainId: 31337, arena: ARENA, me: 0, sessionKey: ws });
  const B = new GameSession({ setup, chainId: 31337, arena: ARENA, me: 1, sessionKey: bs });
  const td = P.setupTypedData(setup, 31337, ARENA);
  const { EIP712Domain, ...types } = td.types;
  const sw = await w.signTypedData(td.domain, types, td.message);
  const sb = await b.signTypedData(td.domain, types, td.message);
  for (const g of [W, B]) {
    g.addSetupSignature(0, sw);
    g.addSetupSignature(1, sb);
  }
  return { W, B, w, b };
}

test("two sessions play fool's mate and produce a settleable proof", async () => {
  const { W, B } = await pair();
  let t = 1000;
  const play = async (from, to, san) => {
    const mover = from.turn === 0 ? from : to;
    const other = mover === from ? to : from;
    const mv = chess.fromSAN(mover.position, san);
    mover.start(t);
    other.start(t);
    t += 800;
    const msg = await mover.makeMove(mv, t);
    t += 50;
    other.receiveMove(msg, t);
  };
  for (const san of ["f3", "e5", "g4", "Qh4#"]) await play(W, B, san);
  assert.deepEqual(W.status(), { over: true, result: 2, reason: 1 });
  assert.equal(W.heads[4], B.heads[4]);
  const rw = await W.signResult(2, 1); // the loser's agent signs too
  const rb = await B.signResult(2, 1);
  B.receiveResult(rw, 0);
  W.receiveResult(rb, 1);
  assert.ok(W.settleable && B.settleable);
  assert.equal(W.settleCalldata(), B.settleCalldata());
  // white alone (the loser) is enough as well
  const solo = GameSession.fromJSON(JSON.parse(JSON.stringify(W.toJSON())));
  solo.result.sigs.black = null;
  assert.ok(solo.settleable);
  assert.equal(solo.anchorCalldata().slice(0, 10), P.encodeCall(P.SIG.anchor, [P.setupValues(W.setup), "0x", "0x", "0x", "0x", "0x", false]).slice(0, 10));
});

test("forged, illegal and clock-cheating moves are refused", async () => {
  const { W, B } = await pair(60, 0);
  W.start(0);
  B.start(0);
  const good = await W.makeMove(chess.fromSAN(W.position, "e4"), 1000);
  // tamper with the move but keep the signature
  assert.throws(() => B.receiveMove({ ...good, move: chess.fromSAN(B.position, "d4") }, 1100), (e) => e.code === "BadHead");
  // inflate the clock: the head no longer matches, and a re-signed head would exceed base + inc
  const forged = { ...good, clock: 61000, head: P.nextHead(B.gameId, good.move, 61000) };
  assert.throws(() => B.receiveMove(forged, 1100), (e) => e.code === "BadMoveSignature");
  B.receiveMove(good, 1100);
  // black thinks 10 s but claims to have used 1 s
  const reply = await B.makeMove(chess.fromSAN(B.position, "e5"), 11100);
  const cheat = { ...reply };
  assert.equal(reply.clock, 60000 - 10000);
  // a black that under-reports time: rebuild a signed message with a better clock
  const lie = 59000;
  const head = P.nextHead(W.heads[1], reply.move, lie);
  const sig = await P.signDigest(B.sessionKey.priv, P.headDigest(31337, ARENA, W.gameId, 2, head));
  assert.throws(() => W.receiveMove({ ...cheat, clock: lie, head, sig }, 11200), (e) => e.code === "ClockDispute");
  W.receiveMove(reply, 11200);
  assert.throws(() => W.receiveMove(reply, 11300), (e) => e.code === "WrongPly");
});
