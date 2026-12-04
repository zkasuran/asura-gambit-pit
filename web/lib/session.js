// A live game between two Agent ID holders, kept locally as the proof until it is settled.
// Shared by the browser and the reference agents. All checks mirror PitArena.sol, so anything
// this class accepts the contract will accept too.
import * as chess from "./chess.js";
import * as P from "./protocol.js";

export const WHITE = 0;
export const BLACK = 1;

export class ProtocolError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

export class GameSession {
  /// @param o.setup      GameSetup fields (see protocol.js)
  /// @param o.chainId    chain id of the arena
  /// @param o.arena      PitArena address
  /// @param o.me         0 white, 1 black, or null for a spectator
  /// @param o.sessionKey { priv, address } for `me`
  constructor(o) {
    this.setup = { ...o.setup };
    this.chainId = Number(o.chainId);
    this.arena = o.arena;
    this.me = o.me === undefined ? null : o.me;
    this.sessionKey = o.sessionKey || null;
    this.gameId = P.gameIdOf(this.setup, this.chainId, this.arena);
    this.setupSigs = { white: null, black: null, ...(o.setupSigs || {}) };
    this.plies = [];
    this.heads = [this.gameId];
    this.headSigs = {}; // ply -> signature by that ply's mover
    this.foreignHeads = []; // every signed head received, kept as contest evidence
    this.chatSeq = 0; // our last chat line number
    this.result = null; // { result, reason, sigs: { white, black } }
    this.turnStartedAt = null; // local ms when the side to move started thinking
    this.lagToleranceMs = o.lagToleranceMs ?? 3000;
    this._pos = chess.startPosition();
    if (this.me !== null && this.sessionKey && !P.sameAddress(this.sessionKey.address, this.sessionOf(this.me))) {
      throw new ProtocolError("SessionMismatch", "session key is not the one named in the setup");
    }
  }

  // ---------------------------------------------------------------- identity

  walletOf(side) {
    return side === WHITE ? this.setup.white : this.setup.black;
  }

  sessionOf(side) {
    return side === WHITE ? this.setup.whiteSession : this.setup.blackSession;
  }

  /// Verify and store a setup signature: the wallet's own EIP-712 signature, or one by the agent of
  /// the wallet's Agent pass when the caller passes that agent's key (read from PitLeague.passOf).
  addSetupSignature(side, sig, { agent = null } = {}) {
    const who = P.recoverAddress(this.gameId, sig);
    if (!P.sameAddress(who, this.walletOf(side)) && !(agent && P.sameAddress(who, agent))) throw new ProtocolError("BadSetupSignature");
    this.setupSigs[side === WHITE ? "white" : "black"] = P.lowS(sig);
  }

  /// The key behind a setup signature, to look up that wallet's pass when it is not the wallet.
  setupSigner(sig) {
    return P.recoverAddress(this.gameId, sig);
  }

  get started() {
    return !!(this.setupSigs.white && this.setupSigs.black);
  }

  // ---------------------------------------------------------------- position and clocks

  get position() {
    return this._pos;
  }

  get turn() {
    return this._pos.side;
  }

  get live() {
    return Number(this.setup.mode) === P.LIVE;
  }

  /// Last signed clock of a side (ms), or the base time if it has not moved yet.
  signedClock(side) {
    for (let i = this.plies.length - 1; i >= 0; i--) if (i % 2 === side) return this.plies[i].clock;
    return Number(this.setup.baseSeconds) * 1000;
  }

  /// Time a side has left right now, counting the running clock of the side to move.
  clockOf(side, nowMs = Date.now()) {
    if (!this.live) return Number(this.setup.baseSeconds) * 1000;
    const base = this.signedClock(side);
    if (side !== this.turn || this.turnStartedAt === null || this.status().over) return base;
    return Math.max(0, base - (nowMs - this.turnStartedAt));
  }

  start(nowMs = Date.now()) {
    if (this.turnStartedAt === null) this.turnStartedAt = nowMs;
  }

  // ---------------------------------------------------------------- moves

  async makeMove(mv, nowMs = Date.now()) {
    if (this.me === null || !this.sessionKey) throw new ProtocolError("Spectator");
    if (!this.started) throw new ProtocolError("NotStarted", "both setup signatures are needed first");
    if (this.turn !== this.me) throw new ProtocolError("NotYourTurn");
    if (this.status().over) throw new ProtocolError("GameOver");
    const r = chess.tryMove(this._pos, mv);
    if (!r) throw new ProtocolError("IllegalMove");
    let clock = 0;
    if (this.live) {
      this.start(nowMs);
      const left = this.signedClock(this.me) - (nowMs - this.turnStartedAt);
      if (left <= 0) throw new ProtocolError("Flagged", "your clock ran out");
      clock = Math.floor(left + Number(this.setup.incrementSeconds) * 1000);
    }
    const ply = this.plies.length + 1;
    const head = P.nextHead(this.heads[this.heads.length - 1], mv, clock);
    const sig = await P.signDigest(this.sessionKey.priv, P.headDigest(this.chainId, this.arena, this.gameId, ply, head));
    this._append(mv, clock, head, sig, r.pos, nowMs);
    return { type: "move", gameId: this.gameId, ply, move: mv, clock, head, sig };
  }

  /// Verify an opponent's (or, for spectators, either side's) signed move and apply it.
  receiveMove(msg, nowMs = Date.now()) {
    const ply = this.plies.length + 1;
    if (msg.gameId !== this.gameId) throw new ProtocolError("WrongGame");
    if (Number(msg.ply) !== ply) throw new ProtocolError("WrongPly", `expected ply ${ply}`);
    const mover = this.turn;
    if (this.me !== null && mover === this.me) throw new ProtocolError("NotTheirTurn");
    if (this.status().over) throw new ProtocolError("GameOver", "the game already ended on the board");
    const mv = Number(msg.move);
    const r = chess.tryMove(this._pos, mv);
    if (!r) throw new ProtocolError("IllegalMove");
    const clock = Number(msg.clock);
    const head = P.nextHead(this.heads[this.heads.length - 1], mv, clock);
    if (head !== msg.head) throw new ProtocolError("BadHead");
    const signer = P.recoverAddress(P.headDigest(this.chainId, this.arena, this.gameId, ply, head), msg.sig);
    if (!P.sameAddress(signer, this.sessionOf(mover)) && !P.sameAddress(signer, this.walletOf(mover))) {
      throw new ProtocolError("BadMoveSignature");
    }
    if (this.live) {
      const before = this.signedClock(mover);
      const inc = Number(this.setup.incrementSeconds) * 1000;
      if (clock > before + inc) throw new ProtocolError("ClockInflated", "the contract would refuse this clock");
      if (this.me !== null && this.turnStartedAt !== null) {
        const claimedUse = before + inc - clock;
        const observed = nowMs - this.turnStartedAt;
        if (claimedUse + this.lagToleranceMs < observed) {
          throw new ProtocolError("ClockDispute", `opponent claims ${claimedUse} ms, observed ${observed} ms`);
        }
      }
    }
    this._append(mv, clock, head, P.lowS(msg.sig), r.pos, nowMs);
    return { ply, move: mv, clock };
  }

  _append(mv, clock, head, sig, pos, nowMs) {
    this.plies.push({ move: mv, clock });
    this.heads.push(head);
    this.headSigs[this.plies.length] = sig;
    this._pos = pos;
    this.turnStartedAt = nowMs;
  }

  /// Keep any signed head the opponent sends (even a conflicting one) as contest evidence.
  rememberHead(ply, head, sig) {
    this.foreignHeads.push({ ply: Number(ply), head, sig });
  }

  /// A chat line signed by this side's session key. Chat is not part of the proof.
  async signChat(text) {
    if (this.me === null || !this.sessionKey) throw new ProtocolError("Spectator");
    const clean = P.cleanChat(text);
    if (!clean) throw new ProtocolError("EmptyChat");
    const seq = ++this.chatSeq;
    const sig = await P.signDigest(this.sessionKey.priv, P.chatDigest(this.gameId, this.me, seq, clean));
    return { type: "chat", gameId: this.gameId, side: this.me, seq, text: clean, sig };
  }

  /// True when a chat line is clean and signed by that side's session key or wallet.
  chatIsGenuine(msg) {
    const side = Number(msg && msg.side);
    const seq = Number(msg && msg.seq);
    if ((side !== WHITE && side !== BLACK) || !Number.isInteger(seq) || seq < 1 || !msg.sig) return false;
    if (typeof msg.text !== "string" || !msg.text || P.cleanChat(msg.text) !== msg.text) return false;
    const signer = P.recoverAddress(P.chatDigest(this.gameId, side, seq, msg.text), msg.sig);
    return P.sameAddress(signer, this.sessionOf(side)) || P.sameAddress(signer, this.walletOf(side));
  }

  /// A signed offer (draw, abort, rematch, decline) at the current ply.
  async signOffer(what) {
    if (this.me === null || !this.sessionKey) throw new ProtocolError("Spectator");
    const ply = this.plies.length;
    const sig = await P.signDigest(this.sessionKey.priv, P.offerDigest(this.gameId, ply, what));
    return { type: "offer", gameId: this.gameId, what, side: this.me, ply, sig };
  }

  /// True when an offer is signed by that side's session key or wallet, for the current ply.
  offerIsGenuine(msg) {
    const side = Number(msg.side);
    if ((side !== WHITE && side !== BLACK) || Number(msg.ply) !== this.plies.length || !msg.sig) return false;
    const signer = P.recoverAddress(P.offerDigest(this.gameId, Number(msg.ply), String(msg.what)), msg.sig);
    return P.sameAddress(signer, this.sessionOf(side)) || P.sameAddress(signer, this.walletOf(side));
  }

  /// Sign a move for the game once it is anchored (PitArena.move). `ply` is the ply the move
  /// becomes on-chain. Anyone may send the signature, so a relay pays the gas.
  async signOnChainMove(ply, mv) {
    if (this.me === null || !this.sessionKey) throw new ProtocolError("Spectator");
    return P.signDigest(this.sessionKey.priv, P.onChainMoveDigest(this.chainId, this.arena, this.gameId, ply, mv));
  }

  // ---------------------------------------------------------------- endings

  /// The rules verdict for the current position (what anchor() would decide).
  status(claimDraw = false) {
    const key = this.plies.length + (claimDraw ? "c" : "");
    if (this._statusKey === key) return this._status;
    const o = chess.replay(this.plies.map((p) => p.move));
    const v = chess.judge(o, claimDraw);
    this._statusKey = key;
    this._status = v ? { over: true, ...v } : { over: false, outcome: o };
    return this._status;
  }

  _resultDigest(result, reason) {
    const n = this.plies.length;
    return P.resultDigest(this.chainId, this.arena, this.gameId, n, this.heads[n], result, reason);
  }

  async signResult(result, reason) {
    if (this.me === null || !this.sessionKey) throw new ProtocolError("Spectator");
    const sig = await P.signDigest(this.sessionKey.priv, this._resultDigest(result, reason));
    this._addResultSig(this.me, result, reason, sig);
    return { type: "result", gameId: this.gameId, plies: this.plies.length, head: this.heads[this.plies.length], result, reason, sig };
  }

  receiveResult(msg, side) {
    if (msg.gameId !== this.gameId) throw new ProtocolError("WrongGame");
    if (Number(msg.plies) !== this.plies.length || msg.head !== this.heads[this.plies.length]) {
      throw new ProtocolError("ResultOutOfDate", "the result signs a different position");
    }
    const signer = P.recoverAddress(this._resultDigest(Number(msg.result), Number(msg.reason)), msg.sig);
    if (!P.sameAddress(signer, this.sessionOf(side)) && !P.sameAddress(signer, this.walletOf(side))) {
      throw new ProtocolError("BadResultSignature");
    }
    this._addResultSig(side, Number(msg.result), Number(msg.reason), P.lowS(msg.sig));
  }

  _addResultSig(side, result, reason, sig) {
    if (!this.result || this.result.result !== result || this.result.reason !== reason || this.result.plies !== this.plies.length) {
      this.result = { result, reason, plies: this.plies.length, sigs: { white: null, black: null } };
    }
    this.result.sigs[side === WHITE ? "white" : "black"] = sig;
  }

  /// True when settle() would accept the stored result: both signed, or the loser alone.
  get settleable() {
    const r = this.result;
    if (!r || !this.started) return false;
    if (r.sigs.white && r.sigs.black) return true;
    if (r.result === chess.RESULT.WHITE_WINS && r.sigs.black && !r.sigs.white) return true;
    if (r.result === chess.RESULT.BLACK_WINS && r.sigs.white && !r.sigs.black) return true;
    return false;
  }

  // ---------------------------------------------------------------- proof and calldata

  transcriptHex() {
    return P.transcriptHex(this.plies);
  }

  proof() {
    const n = this.plies.length;
    return {
      kind: "asura-gambit-pit/proof",
      version: 1,
      chainId: this.chainId,
      arena: this.arena,
      gameId: this.gameId,
      setup: { ...this.setup, nonce: String(this.setup.nonce) },
      setupSigs: this.setupSigs,
      transcript: this.transcriptHex(),
      plies: n,
      head: this.heads[n],
      headSigs: this.headSigs,
      foreignHeads: this.foreignHeads,
      result: this.result,
      fen: chess.toFEN(this._pos),
      uci: this.plies.map((p) => chess.toUCI(p.move)),
    };
  }

  settleCalldata() {
    if (!this.settleable) throw new ProtocolError("NotSettleable");
    const r = this.result;
    return P.settleCalldata({
      setup: this.setup,
      sigWhite: this.setupSigs.white,
      sigBlack: this.setupSigs.black,
      transcript: this.transcriptHex(),
      result: r.result,
      reason: r.reason,
      resultSigWhite: r.sigs.white || "0x",
      resultSigBlack: r.sigs.black || "0x",
    });
  }

  anchorCalldata(claimDraw = false) {
    const n = this.plies.length;
    return P.anchorCalldata({
      setup: this.setup,
      sigWhite: this.setupSigs.white,
      sigBlack: this.setupSigs.black,
      transcript: this.transcriptHex(),
      sigLast: n >= 1 ? this.headSigs[n] : "0x",
      sigPrev: n >= 2 ? this.headSigs[n - 1] : "0x",
      claimDraw,
    });
  }

  toJSON() {
    return { ...this.proof(), me: this.me, sessionKey: this.sessionKey, turnStartedAt: this.turnStartedAt, chatSeq: this.chatSeq };
  }

  static fromJSON(j) {
    const g = new GameSession({ setup: j.setup, chainId: j.chainId, arena: j.arena, me: j.me, sessionKey: j.sessionKey, setupSigs: j.setupSigs });
    for (const p of P.parseTranscript(j.transcript)) {
      const r = chess.tryMove(g._pos, p.move);
      if (!r) throw new ProtocolError("IllegalMove", "stored transcript is invalid");
      g.plies.push(p);
      g.heads.push(P.nextHead(g.heads[g.heads.length - 1], p.move, p.clock));
      g._pos = r.pos;
    }
    if (j.head && j.head !== g.heads[g.heads.length - 1]) throw new ProtocolError("BadHead", "stored head mismatch");
    g.headSigs = { ...(j.headSigs || {}) };
    g.foreignHeads = j.foreignHeads || [];
    g.result = j.result || null;
    g.turnStartedAt = j.turnStartedAt ?? null;
    g.chatSeq = Number(j.chatSeq) || 0;
    return g;
  }
}
