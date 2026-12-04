// What a player does once a game is on-chain. Shared by the browser and the reference agents:
// these are pure decisions over PitArena state, and the callers do the reading and sending.
//
// A game goes on-chain when one player anchors it. From then on the chain is the clock, so the
// other player must notice and answer:
//   1. contest, if the anchoring player signed something that conflicts with what they anchored
//      (this has to come first: an on-chain move accepts the anchored history and closes the contest)
//   2. otherwise play on-chain: each move is an OnChainMove signed by the session key, which a relay
//      sends, so no gas and no wallet prompt are needed
//   3. claim a timeout when the other side's on-chain clock runs out, and finalize a pending result
import * as chess from "./chess.js";
import * as P from "./protocol.js";

export const STATE = { NONE: 0, ANCHORED: 1, PENDING: 2, SETTLED: 3 };

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/// Normalise PitArena.gameOf as returned by ethers or by the browser ABI codec (both index by
/// field). The struct holds token ids only: wallets and session keys stay internal to the arena.
export function gameFromChain(r) {
  const n = (i) => Number(r[i]);
  return {
    state: n(0),
    result: n(1),
    reason: n(2),
    mode: n(3),
    anchorer: n(4), // 1 white, 2 black
    accepted: Boolean(r[5]),
    rated: Boolean(r[6]),
    plies: n(8),
    anchoredPlies: n(9),
    baseSeconds: n(10),
    incrementSeconds: n(11),
    anchoredAt: n(15),
    turnStart: n(16),
    settledBlock: n(18),
    clockWhite: n(19),
    clockBlack: n(20),
    head: String(r[25]).toLowerCase(),
    anchoredHead: String(r[26]).toLowerCase(),
    board: BigInt(r[27]),
    meta: BigInt(r[28]),
  };
}

/// Side to move in an anchored game: 0 white, 1 black.
export const sideToMove = (g) => Number(g.meta & 1n);

/// The position the chain holds (shared engine encoding).
export const positionOf = (g) => chess.decode(g.board, g.meta);

/// True when the side to move has run out of time at chain time `now` (seconds), as
/// PitArena.claimTimeout decides it.
export function flagged(g, now) {
  const elapsed = Math.max(0, now - g.turnStart);
  if (g.mode === P.LIVE) return elapsed * 1000 > (sideToMove(g) === 0 ? g.clockWhite : g.clockBlack);
  return elapsed > g.baseSeconds;
}

/// Milliseconds the side to move has left at chain time `now`, like PitArena.timeLeft.
export function timeLeftMs(g, now) {
  const elapsed = Math.max(0, now - g.turnStart) * 1000;
  const left = g.mode === P.LIVE ? (sideToMove(g) === 0 ? g.clockWhite : g.clockBlack) : g.baseSeconds * 1000;
  return Math.max(0, left - elapsed);
}

/// The anchored transcript, if the local proof already holds it: true when the anchored head is
/// the local head at the anchored ply. Otherwise the caller reads it from the GameTranscript event.
export function localAnchoredTranscript(session, g) {
  if (g.anchoredPlies > session.plies.length) return null;
  if (!same(session.heads[g.anchoredPlies], g.anchoredHead)) return null;
  return P.transcriptHex(session.plies.slice(0, g.anchoredPlies));
}

/// A head the anchoring player signed that conflicts with what they anchored: one beyond the
/// anchored ply (an old position was anchored) or a different head at a ply inside it (a move was
/// rewritten). Checks every signature like PitArena.contest does. Returns { ply, head, sig } or null.
export function findConflict(session, anchoredHex, anchorerSide) {
  const anchored = P.parseTranscript(anchoredHex);
  const heads = P.headChain(session.gameId, anchored);
  const evidence = [...session.foreignHeads];
  for (const [k, sig] of Object.entries(session.headSigs)) {
    const ply = Number(k);
    if ((ply - 1) % 2 === anchorerSide) evidence.push({ ply, head: session.heads[ply], sig });
  }
  for (const e of evidence) {
    const ply = Number(e && e.ply);
    if (!e || !e.sig || !e.head || !(ply >= 1)) continue;
    const signer = P.recoverAddress(P.headDigest(session.chainId, session.arena, session.gameId, ply, e.head), e.sig);
    if (!signer || !(same(signer, session.sessionOf(anchorerSide)) || same(signer, session.walletOf(anchorerSide)))) continue;
    if (ply > anchored.length || !same(heads[ply], e.head)) return { ply, head: e.head, sig: e.sig };
  }
  return null;
}

/// The next step for player `me` (0 white, 1 black) at chain time `now` (seconds).
/// `conflict` is findConflict's result, or null. Kinds: contest, move, claimTimeout, finalize,
/// wait (with `until`, chain seconds), done.
export function plan(g, me, now, conflict = null) {
  if (g.state === STATE.SETTLED || g.state === STATE.NONE) return { kind: g.state === STATE.SETTLED ? "done" : "none" };
  const closes = g.anchoredAt + P.contestWindow(g.mode, g.baseSeconds);
  const theyAnchored = g.anchorer === 2 - me;
  if (conflict && theyAnchored && !g.accepted && now <= closes) return { kind: "contest", ...conflict };
  if (g.state === STATE.PENDING) return g.accepted || now > closes ? { kind: "finalize" } : { kind: "wait", until: closes + 1 };
  const side = sideToMove(g);
  if (flagged(g, now)) return side === me ? { kind: "wait", until: now + 5 } : { kind: "claimTimeout" };
  if (side === me) return { kind: "move", leftMs: timeLeftMs(g, now) };
  return { kind: "wait", until: now + Math.ceil(timeLeftMs(g, now) / 1000) + 1 };
}
