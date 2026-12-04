// Asura Gambit Pit chess rules, shared by the web app, the reference agents and the relay.
// Clean-room, no dependencies. Mirrors contracts/src/ChessEngine.sol exactly:
//   square  a1 = 0 ... h8 = 63 (rank * 8 + file)
//   piece   0 empty, white P1 N2 B3 R4 Q5 K6, black = white | 8
//   move    from | to << 6 | promo << 12, promo 0 or 2 N, 3 B, 4 R, 5 Q; castling = king two squares
//   rights  K=1 Q=2 k=4 q=8
// Both engines are tested against the same python-chess vectors (contracts/test/vectors).

export const WHITE = 0;
export const BLACK = 1;
export const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

const FEN_CODE = { P: 1, N: 2, B: 3, R: 4, Q: 5, K: 6, p: 9, n: 10, b: 11, r: 12, q: 13, k: 14 };
const CODE_FEN = ".PNBRQK..pnbrqk";
const SAN_PIECE = ["", "", "N", "B", "R", "Q", "K"];
const PROMO_LETTER = { 2: "n", 3: "b", 4: "r", 5: "q" };
const LETTER_PROMO = { n: 2, b: 3, r: 4, q: 5 };

export const squareName = (s) => "abcdefgh"[s & 7] + String((s >> 3) + 1);
export const squareOf = (name) => {
  if (!/^[a-h][1-8]$/.test(name)) return -1;
  return (name.charCodeAt(1) - 49) * 8 + (name.charCodeAt(0) - 97);
};
export const moveOf = (from, to, promo = 0) => from | (to << 6) | (promo << 12);
export const fromOf = (mv) => mv & 63;
export const toOf = (mv) => (mv >> 6) & 63;
export const promoOf = (mv) => (mv >> 12) & 7;

// ---------------------------------------------------------------- positions

export function fromFEN(fen) {
  const parts = String(fen).trim().split(/\s+/);
  if (parts.length < 4) throw new Error("bad FEN");
  const sq = new Uint8Array(64);
  const rows = parts[0].split("/");
  if (rows.length !== 8) throw new Error("bad FEN board");
  for (let i = 0; i < 8; i++) {
    const rank = 7 - i;
    let file = 0;
    for (const ch of rows[i]) {
      if (/[1-8]/.test(ch)) file += Number(ch);
      else if (FEN_CODE[ch]) {
        if (file > 7) throw new Error("bad FEN rank");
        sq[rank * 8 + file] = FEN_CODE[ch];
        file++;
      } else throw new Error("bad FEN piece");
    }
    if (file !== 8) throw new Error("bad FEN rank width");
  }
  let rights = 0;
  if (parts[2] !== "-") {
    for (const ch of parts[2]) rights |= { K: 1, Q: 2, k: 4, q: 8 }[ch] || 0;
  }
  const ep = parts[3] === "-" ? 0 : squareOf(parts[3]);
  const pos = {
    sq,
    side: parts[1] === "b" ? BLACK : WHITE,
    rights,
    ep: ep > 0 ? ep : 0,
    halfmove: Number(parts[4] || 0),
    fullmove: Number(parts[5] || 1),
    wk: sq.indexOf(6),
    bk: sq.indexOf(14),
  };
  if (pos.wk < 0 || pos.bk < 0) throw new Error("FEN needs both kings");
  return pos;
}

export function startPosition() {
  return fromFEN(START_FEN);
}

export function toFEN(pos) {
  const rows = [];
  for (let rank = 7; rank >= 0; rank--) {
    let row = "";
    let empty = 0;
    for (let file = 0; file < 8; file++) {
      const p = pos.sq[rank * 8 + file];
      if (!p) empty++;
      else {
        if (empty) row += empty;
        empty = 0;
        row += CODE_FEN[p];
      }
    }
    if (empty) row += empty;
    rows.push(row);
  }
  let cr = "";
  if (pos.rights & 1) cr += "K";
  if (pos.rights & 2) cr += "Q";
  if (pos.rights & 4) cr += "k";
  if (pos.rights & 8) cr += "q";
  const ep = epLegal(pos);
  return `${rows.join("/")} ${pos.side ? "b" : "w"} ${cr || "-"} ${ep ? squareName(ep) : "-"} ${pos.halfmove} ${pos.fullmove}`;
}

/// Solidity encoding: board nibbles and meta as 0x-hex strings.
export function encode(pos) {
  let board = 0n;
  for (let s = 0; s < 64; s++) if (pos.sq[s]) board |= BigInt(pos.sq[s]) << BigInt(4 * s);
  const meta =
    BigInt(pos.side) |
    (BigInt(pos.rights) << 1n) |
    (BigInt(pos.ep) << 8n) |
    (BigInt(pos.halfmove & 0xffff) << 16n) |
    (BigInt(pos.wk) << 48n) |
    (BigInt(pos.bk) << 56n);
  return { board: "0x" + board.toString(16).padStart(64, "0"), meta: "0x" + meta.toString(16) };
}

export function decode(boardHex, metaHex) {
  const board = BigInt(boardHex);
  const meta = BigInt(metaHex);
  const sq = new Uint8Array(64);
  for (let s = 0; s < 64; s++) sq[s] = Number((board >> BigInt(4 * s)) & 15n);
  return {
    sq,
    side: Number(meta & 1n),
    rights: Number((meta >> 1n) & 15n),
    ep: Number((meta >> 8n) & 0xffn),
    halfmove: Number((meta >> 16n) & 0xffffn),
    fullmove: 1,
    wk: Number((meta >> 48n) & 63n),
    bk: Number((meta >> 56n) & 63n),
  };
}

// ---------------------------------------------------------------- attacks

function ray(sq, s, mag, up, n, a1, a2) {
  for (let i = 0; i < n; i++) {
    s = up ? s + mag : s - mag;
    const p = sq[s];
    if (p) return p === a1 || p === a2;
  }
  return false;
}

/// Is square `s` attacked by side `by` on board array `sq`.
export function attackedOn(sq, s, by) {
  const r = s >> 3;
  const f = s & 7;
  const c = by << 3;
  if (by === 0) {
    if (r > 0) {
      if (f > 0 && sq[s - 9] === 1) return true;
      if (f < 7 && sq[s - 7] === 1) return true;
    }
  } else if (r < 7) {
    if (f > 0 && sq[s + 7] === 9) return true;
    if (f < 7 && sq[s + 9] === 9) return true;
  }
  const n = 2 | c;
  if (r < 7) {
    if (f < 6 && sq[s + 10] === n) return true;
    if (f > 1 && sq[s + 6] === n) return true;
    if (r < 6) {
      if (f < 7 && sq[s + 17] === n) return true;
      if (f > 0 && sq[s + 15] === n) return true;
    }
  }
  if (r > 0) {
    if (f < 6 && sq[s - 6] === n) return true;
    if (f > 1 && sq[s - 10] === n) return true;
    if (r > 1) {
      if (f < 7 && sq[s - 15] === n) return true;
      if (f > 0 && sq[s - 17] === n) return true;
    }
  }
  const k = 6 | c;
  if (r < 7) {
    if (sq[s + 8] === k) return true;
    if (f > 0 && sq[s + 7] === k) return true;
    if (f < 7 && sq[s + 9] === k) return true;
  }
  if (r > 0) {
    if (sq[s - 8] === k) return true;
    if (f > 0 && sq[s - 9] === k) return true;
    if (f < 7 && sq[s - 7] === k) return true;
  }
  if (f > 0 && sq[s - 1] === k) return true;
  if (f < 7 && sq[s + 1] === k) return true;
  const q = 5 | c;
  const rk = 4 | c;
  const bi = 3 | c;
  if (ray(sq, s, 8, true, 7 - r, rk, q)) return true;
  if (ray(sq, s, 8, false, r, rk, q)) return true;
  if (ray(sq, s, 1, true, 7 - f, rk, q)) return true;
  if (ray(sq, s, 1, false, f, rk, q)) return true;
  if (ray(sq, s, 9, true, Math.min(7 - r, 7 - f), bi, q)) return true;
  if (ray(sq, s, 7, true, Math.min(7 - r, f), bi, q)) return true;
  if (ray(sq, s, 7, false, Math.min(r, 7 - f), bi, q)) return true;
  if (ray(sq, s, 9, false, Math.min(r, f), bi, q)) return true;
  return false;
}

export function inCheck(pos) {
  return attackedOn(pos.sq, pos.side === 0 ? pos.wk : pos.bk, pos.side ^ 1);
}

// ---------------------------------------------------------------- move validation

const dist = (a, b) => (a > b ? a - b : b - a);

function pawnMove(pos, from, to, promo, side, cap) {
  const fr = from >> 3;
  const tr = to >> 3;
  const ff = from & 7;
  const tf = to & 7;
  if (tr === (side === 0 ? 7 : 0)) {
    if (promo < 2 || promo > 5) return null;
  } else if (promo !== 0) return null;
  const step = side === 0 ? tr === fr + 1 : tr + 1 === fr;
  if (step) {
    if (tf === ff) return cap === 0 ? { ep: 0, epCap: false } : null;
    if (tf + 1 === ff || ff + 1 === tf) {
      if (cap !== 0) return { ep: 0, epCap: false };
      const victim = side === 0 ? to - 8 : to + 8;
      if (pos.ep !== 0 && to === pos.ep && pos.sq[victim] === (side === 0 ? 9 : 1)) return { ep: 0, epCap: true };
    }
    return null;
  }
  if (tf !== ff || cap !== 0) return null;
  if (side === 0) {
    if (fr === 1 && tr === 3 && pos.sq[from + 8] === 0) return { ep: from + 8, epCap: false };
  } else if (fr === 6 && tr === 4 && pos.sq[from - 8] === 0) return { ep: from - 8, epCap: false };
  return null;
}

function kingMove(pos, from, to, side, rights) {
  const dr = dist(from >> 3, to >> 3);
  const df = dist(from & 7, to & 7);
  if (dr <= 1 && df <= 1) return { rookFrom: 0, rookTo: 0 };
  const home = side === 0 ? 4 : 60;
  if (from !== home || dr !== 0 || df !== 2) return null;
  const enemy = side ^ 1;
  const rook = 4 | (side << 3);
  const sq = pos.sq;
  if (to === home + 2) {
    if ((rights & (side === 0 ? 1 : 4)) === 0) return null;
    if (sq[home + 3] !== rook || sq[home + 1] !== 0 || sq[home + 2] !== 0) return null;
    if (attackedOn(sq, home, enemy) || attackedOn(sq, home + 1, enemy) || attackedOn(sq, home + 2, enemy)) return null;
    return { rookFrom: home + 3, rookTo: home + 1 };
  }
  if ((rights & (side === 0 ? 2 : 8)) === 0) return null;
  if (sq[home - 4] !== rook || sq[home - 1] !== 0 || sq[home - 2] !== 0 || sq[home - 3] !== 0) return null;
  if (attackedOn(sq, home, enemy) || attackedOn(sq, home - 1, enemy) || attackedOn(sq, home - 2, enemy)) return null;
  return { rookFrom: home - 4, rookTo: home - 1 };
}

function knightOk(from, to) {
  const dr = dist(from >> 3, to >> 3);
  const df = dist(from & 7, to & 7);
  return (dr === 1 && df === 2) || (dr === 2 && df === 1);
}

function sliderOk(sq, from, to, t) {
  const fr = from >> 3;
  const ff = from & 7;
  const tr = to >> 3;
  const tf = to & 7;
  const dr = dist(fr, tr);
  const df = dist(ff, tf);
  const orth = (dr === 0) !== (df === 0);
  const diag = dr !== 0 && dr === df;
  if (t === 3) {
    if (!diag) return false;
  } else if (t === 4) {
    if (!orth) return false;
  } else if (!orth && !diag) return false;
  const stepSize = dr === 0 ? 1 : df === 0 ? 8 : tr > fr === tf > ff ? 9 : 7;
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  for (let s = lo + stepSize; s < hi; s += stepSize) if (sq[s] !== 0) return false;
  return true;
}

/// Validate and apply. Returns { pos, capture } or null for an illegal move.
export function tryMove(pos, mv) {
  if (!Number.isInteger(mv) || mv < 0 || mv >> 15) return null;
  const from = mv & 63;
  const to = (mv >> 6) & 63;
  const promo = (mv >> 12) & 7;
  if (from === to) return null;
  const side = pos.side;
  const s = pos.sq;
  const p = s[from];
  if (p === 0 || p >> 3 !== side) return null;
  const t = p & 7;
  if (t === 0 || t === 7) return null;
  const cap = s[to];
  if (cap !== 0 && (cap >> 3 === side || (cap & 7) === 6)) return null;
  let capture = cap !== 0;
  let zeroing = capture;
  let newEp = 0;
  let rights = pos.rights;
  let wk = pos.wk;
  let bk = pos.bk;
  const ns = s.slice();
  if (t === 1) {
    zeroing = true;
    const r = pawnMove(pos, from, to, promo, side, cap);
    if (!r) return null;
    newEp = r.ep;
    if (r.epCap) {
      ns[side === 0 ? to - 8 : to + 8] = 0;
      capture = true;
    }
    ns[from] = 0;
    ns[to] = promo ? promo | (side << 3) : p;
  } else {
    if (promo !== 0) return null;
    if (t === 6) {
      const k = kingMove(pos, from, to, side, rights);
      if (!k) return null;
      if (k.rookFrom !== k.rookTo) {
        ns[k.rookFrom] = 0;
        ns[k.rookTo] = 4 | (side << 3);
      }
      if (side === 0) {
        wk = to;
        rights &= 12;
      } else {
        bk = to;
        rights &= 3;
      }
    } else if (t === 2) {
      if (!knightOk(from, to)) return null;
    } else if (!sliderOk(s, from, to, t)) return null;
    ns[from] = 0;
    ns[to] = p;
  }
  if (from === 0 || to === 0) rights &= 13;
  if (from === 7 || to === 7) rights &= 14;
  if (from === 56 || to === 56) rights &= 7;
  if (from === 63 || to === 63) rights &= 11;
  if (attackedOn(ns, side === 0 ? wk : bk, side ^ 1)) return null;
  const halfmove = zeroing ? 0 : Math.min(pos.halfmove + 1, 0xffff);
  return {
    pos: { sq: ns, side: side ^ 1, rights, ep: newEp, halfmove, fullmove: pos.fullmove + (side === 1 ? 1 : 0), wk, bk },
    capture,
  };
}

export const isLegal = (pos, mv) => tryMove(pos, mv) !== null;

// ---------------------------------------------------------------- generation

function candidates(pos) {
  const out = [];
  const side = pos.side;
  const sq = pos.sq;
  for (let s = 0; s < 64; s++) {
    const p = sq[s];
    if (p === 0 || p >> 3 !== side) continue;
    const t = p & 7;
    const r = s >> 3;
    const f = s & 7;
    if (t === 1) {
      const tg = [];
      if (side === 0) {
        if (r === 7) continue;
        tg.push(s + 8);
        if (r === 1) tg.push(s + 16);
        if (f > 0) tg.push(s + 7);
        if (f < 7) tg.push(s + 9);
      } else {
        if (r === 0) continue;
        tg.push(s - 8);
        if (r === 6) tg.push(s - 16);
        if (f > 0) tg.push(s - 9);
        if (f < 7) tg.push(s - 7);
      }
      const promotes = side === 0 ? r === 6 : r === 1;
      for (const to of tg) {
        if (promotes) for (const pr of [5, 4, 3, 2]) out.push(moveOf(s, to, pr));
        else out.push(moveOf(s, to));
      }
    } else if (t === 2) {
      if (r < 7 && f < 6) out.push(moveOf(s, s + 10));
      if (r < 7 && f > 1) out.push(moveOf(s, s + 6));
      if (r < 6 && f < 7) out.push(moveOf(s, s + 17));
      if (r < 6 && f > 0) out.push(moveOf(s, s + 15));
      if (r > 0 && f < 6) out.push(moveOf(s, s - 6));
      if (r > 0 && f > 1) out.push(moveOf(s, s - 10));
      if (r > 1 && f < 7) out.push(moveOf(s, s - 15));
      if (r > 1 && f > 0) out.push(moveOf(s, s - 17));
    } else if (t === 6) {
      if (r < 7) {
        out.push(moveOf(s, s + 8));
        if (f > 0) out.push(moveOf(s, s + 7));
        if (f < 7) out.push(moveOf(s, s + 9));
      }
      if (r > 0) {
        out.push(moveOf(s, s - 8));
        if (f > 0) out.push(moveOf(s, s - 9));
        if (f < 7) out.push(moveOf(s, s - 7));
      }
      if (f > 0) out.push(moveOf(s, s - 1));
      if (f < 7) out.push(moveOf(s, s + 1));
      const home = side === 0 ? 4 : 60;
      if (s === home) {
        if (pos.rights & (side === 0 ? 1 : 4)) out.push(moveOf(s, home + 2));
        if (pos.rights & (side === 0 ? 2 : 8)) out.push(moveOf(s, home - 2));
      }
    } else {
      const dirs = [];
      if (t !== 3) dirs.push([8, true, 7 - r], [8, false, r], [1, true, 7 - f], [1, false, f]);
      if (t !== 4) {
        dirs.push([9, true, Math.min(7 - r, 7 - f)], [7, true, Math.min(7 - r, f)]);
        dirs.push([7, false, Math.min(r, 7 - f)], [9, false, Math.min(r, f)]);
      }
      for (const [mag, up, n] of dirs) {
        let to = s;
        for (let i = 0; i < n; i++) {
          to = up ? to + mag : to - mag;
          const q = sq[to];
          if (q !== 0 && q >> 3 === side) break;
          out.push(moveOf(s, to));
          if (q !== 0) break;
        }
      }
    }
  }
  return out;
}

export function legalMoves(pos) {
  return candidates(pos).filter((mv) => tryMove(pos, mv) !== null);
}

export function hasLegalMove(pos) {
  for (const mv of candidates(pos)) if (tryMove(pos, mv)) return true;
  return false;
}

// ---------------------------------------------------------------- draws, keys, status

/// python-chess has_insufficient_material, per color.
export function insufficient(pos) {
  const cnt = [new Array(8).fill(0), new Array(8).fill(0)];
  let dark = 0;
  let light = 0;
  for (let s = 0; s < 64; s++) {
    const p = pos.sq[s];
    if (!p) continue;
    cnt[p >> 3][p & 7]++;
    cnt[p >> 3][0]++;
    if ((p & 7) === 3) {
      if ((((s >> 3) + (s & 7)) & 1) === 0) dark++;
      else light++;
    }
  }
  const forColor = (c) => {
    const o = c ^ 1;
    if (cnt[c][1] + cnt[c][4] + cnt[c][5] !== 0) return false;
    if (cnt[c][2] !== 0) return cnt[c][0] <= 2 && cnt[o][1] + cnt[o][2] + cnt[o][3] + cnt[o][4] === 0;
    if (cnt[c][3] !== 0) return (dark === 0 || light === 0) && cnt[0][1] + cnt[1][1] === 0 && cnt[0][2] + cnt[1][2] === 0;
    return true;
  };
  return { white: forColor(0), black: forColor(1) };
}

/// The en passant square only when a legal en passant capture exists.
export function epLegal(pos) {
  const ep = pos.ep;
  if (!ep) return 0;
  const f = ep & 7;
  const tries =
    pos.side === 0
      ? [f > 0 && pos.sq[ep - 9] === 1 ? ep - 9 : -1, f < 7 && pos.sq[ep - 7] === 1 ? ep - 7 : -1]
      : [f > 0 && pos.sq[ep + 7] === 9 ? ep + 7 : -1, f < 7 && pos.sq[ep + 9] === 9 ? ep + 9 : -1];
  for (const from of tries) if (from >= 0 && tryMove(pos, moveOf(from, ep))) return ep;
  return 0;
}

export function positionKey(pos) {
  return Array.from(pos.sq).join(",") + "|" + (pos.side | (pos.rights << 1)) + "|" + epLegal(pos);
}

export function status(pos) {
  const ins = insufficient(pos);
  return { inCheck: inCheck(pos), hasLegalMove: hasLegalMove(pos), insufficientWhite: ins.white, insufficientBlack: ins.black };
}

export function material(pos) {
  const v = [0, 1, 3, 3, 5, 9, 0, 0];
  let white = 0;
  let black = 0;
  for (let s = 0; s < 64; s++) {
    const p = pos.sq[s];
    if (!p) continue;
    if (p >> 3) black += v[p & 7];
    else white += v[p & 7];
  }
  return { white, black };
}

/// ChessEngine.bestReplyBalance: the material balance (side to move minus the other side) after
/// the best immediate reply of the side to move, or -Infinity with no legal move.
export function bestReplyBalance(pos) {
  let best = -Infinity;
  for (const mv of legalMoves(pos)) {
    const m = material(tryMove(pos, mv).pos);
    const bal = pos.side === 0 ? m.white - m.black : m.black - m.white;
    if (bal > best) best = bal;
  }
  return best;
}

// Result and reason codes, identical to PitArena.sol.
export const RESULT = { WHITE_WINS: 1, BLACK_WINS: 2, DRAW: 3, ABORTED: 4 };
export const REASON = {
  CHECKMATE: 1, RESIGN: 2, TIMEOUT: 3, STALEMATE: 4, INSUFFICIENT: 5, FIFTY_MOVES: 6, THREEFOLD: 7,
  AGREEMENT: 8, FIVEFOLD: 9, SEVENTYFIVE_MOVES: 10, TIMEOUT_VS_INSUFFICIENT: 11, FORFEIT: 12, ABANDONED: 13,
  MOVE_LIMIT: 14,
};
export const REASON_TEXT = {
  1: "checkmate", 2: "resignation", 3: "time", 4: "stalemate", 5: "insufficient material", 6: "fifty-move rule",
  7: "threefold repetition", 8: "agreement", 9: "fivefold repetition", 10: "seventy-five move rule",
  11: "time vs insufficient material", 12: "forfeit", 13: "abandoned", 14: "move limit",
};
/// PitArena.MAX_PLIES: a game that reaches it is a draw.
export const MAX_PLIES = 1200;

/// Replay moves from a start position with the contract's rules. Throws on an illegal move or
/// on a move after an automatic end (seventy-five moves, insufficient material after a capture or
/// a promotion).
export function replay(moves, start = startPosition()) {
  let pos = start;
  const keys = [positionKey(pos)];
  let lastZero = 0;
  for (let i = 0; i < moves.length; i++) {
    if (pos.halfmove >= 150) throw Object.assign(new Error(`game already over before ply ${i}`), { ply: i, code: "GameAlreadyOver" });
    const r = tryMove(pos, moves[i]);
    if (!r) throw Object.assign(new Error(`illegal move at ply ${i}`), { ply: i, code: "IllegalMove" });
    pos = r.pos;
    if (pos.halfmove === 0) lastZero = i + 1;
    if ((r.capture || promoOf(moves[i])) && i + 1 < moves.length) {
      const ins = insufficient(pos);
      if (ins.white && ins.black) throw Object.assign(new Error(`game already over at ply ${i + 1}`), { ply: i + 1, code: "GameAlreadyOver" });
    }
    keys.push(positionKey(pos));
  }
  const fin = keys[keys.length - 1];
  let repetitions = 0;
  for (let j = lastZero; j < keys.length; j++) if (keys[j] === fin) repetitions++;
  return { pos, plies: moves.length, repetitions, ...status(pos) };
}

/// The contract's verdict (PitArena._judge). Returns null while the game goes on.
export function judge(outcome, claimDraw = false) {
  if (!outcome.hasLegalMove) {
    if (!outcome.inCheck) return { result: RESULT.DRAW, reason: REASON.STALEMATE };
    return { result: outcome.pos.side === 1 ? RESULT.WHITE_WINS : RESULT.BLACK_WINS, reason: REASON.CHECKMATE };
  }
  if (outcome.insufficientWhite && outcome.insufficientBlack) return { result: RESULT.DRAW, reason: REASON.INSUFFICIENT };
  if (outcome.repetitions >= 5) return { result: RESULT.DRAW, reason: REASON.FIVEFOLD };
  if (outcome.pos.halfmove >= 150) return { result: RESULT.DRAW, reason: REASON.SEVENTYFIVE_MOVES };
  if (outcome.plies >= MAX_PLIES) return { result: RESULT.DRAW, reason: REASON.MOVE_LIMIT };
  if (claimDraw) {
    if (outcome.repetitions >= 3) return { result: RESULT.DRAW, reason: REASON.THREEFOLD };
    if (outcome.pos.halfmove >= 100) return { result: RESULT.DRAW, reason: REASON.FIFTY_MOVES };
  }
  return null;
}

// ---------------------------------------------------------------- notation

export function toUCI(mv) {
  const pr = promoOf(mv);
  return squareName(fromOf(mv)) + squareName(toOf(mv)) + (pr ? PROMO_LETTER[pr] : "");
}

export function fromUCI(pos, uci) {
  const m = /^([a-h][1-8])([a-h][1-8])([nbrq])?$/.exec(String(uci).trim().toLowerCase());
  if (!m) return null;
  const mv = moveOf(squareOf(m[1]), squareOf(m[2]), m[3] ? LETTER_PROMO[m[3]] : 0);
  return isLegal(pos, mv) ? mv : null;
}

export function toSAN(pos, mv) {
  const r = tryMove(pos, mv);
  if (!r) return null;
  const from = fromOf(mv);
  const to = toOf(mv);
  const p = pos.sq[from];
  const t = p & 7;
  let san;
  if (t === 6 && dist(from & 7, to & 7) === 2) {
    san = (to & 7) === 6 ? "O-O" : "O-O-O";
  } else {
    const capture = r.capture;
    if (t === 1) {
      san = (capture ? "abcdefgh"[from & 7] + "x" : "") + squareName(to);
      if (promoOf(mv)) san += "=" + SAN_PIECE[promoOf(mv)];
    } else {
      const rivals = legalMoves(pos).filter((m) => m !== mv && toOf(m) === to && pos.sq[fromOf(m)] === p);
      let dis = "";
      if (rivals.length) {
        const sameFile = rivals.some((m) => (fromOf(m) & 7) === (from & 7));
        const sameRank = rivals.some((m) => fromOf(m) >> 3 === from >> 3);
        if (!sameFile) dis = "abcdefgh"[from & 7];
        else if (!sameRank) dis = String((from >> 3) + 1);
        else dis = squareName(from);
      }
      san = SAN_PIECE[t] + dis + (capture ? "x" : "") + squareName(to);
    }
  }
  if (inCheck(r.pos)) san += hasLegalMove(r.pos) ? "+" : "#";
  return san;
}

export function fromSAN(pos, san) {
  const clean = String(san).trim().replace(/[+#!?]+$/, "").replace(/^0-0(-0)?$/, (x) => x.replace(/0/g, "O"));
  for (const mv of legalMoves(pos)) {
    if (toSAN(pos, mv).replace(/[+#]$/, "") === clean) return mv;
  }
  return null;
}

/// SAN list for a move sequence from a start position.
export function sanLine(moves, start = startPosition()) {
  let pos = start;
  const out = [];
  for (const mv of moves) {
    const san = toSAN(pos, mv);
    if (!san) break;
    out.push(san);
    pos = tryMove(pos, mv).pos;
  }
  return out;
}

export function pgn(moves, tags = {}, start = startPosition()) {
  const head = Object.entries(tags)
    .map(([k, v]) => `[${k} "${String(v).replace(/["\\]/g, "")}"]`)
    .join("\n");
  const sans = sanLine(moves, start);
  let body = "";
  sans.forEach((s, i) => {
    if (i % 2 === 0) body += `${i / 2 + 1}. `;
    body += s + " ";
  });
  return (head ? head + "\n\n" : "") + (body + (tags.Result || "*")).trim() + "\n";
}

// ---------------------------------------------------------------- packing

/// Packed big-endian uint16 moves as 0x-hex, the GambitBook line format.
export function packMoves(moves) {
  return "0x" + moves.map((m) => m.toString(16).padStart(4, "0")).join("");
}

export function unpackMoves(hex) {
  const h = String(hex).replace(/^0x/, "");
  const out = [];
  for (let i = 0; i + 4 <= h.length; i += 4) out.push(parseInt(h.slice(i, i + 4), 16));
  return out;
}
