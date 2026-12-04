// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IMateVerifier} from "./IMateVerifier.sol";

/// @title ChessEngine
/// @notice The complete rules of standard chess, on-chain and clean-room: legality, check,
///         checkmate, stalemate, castling, en passant, promotion, insufficient material, the
///         fifty and seventy-five move rules and repetition keys. It replays a finished game
///         transcript, validates single moves for on-chain play and verifies puzzles.
/// @dev    Pure functions only. No storage, no owner.
///
///         board  64 nibbles in one uint256, square s at bits [4s, 4s+3]. a1 = 0, h8 = 63.
///                0 empty, white P1 N2 B3 R4 Q5 K6, black = white | 8.
///         meta   bit 0 side to move (1 = black). bits 1-4 castling rights K=1 Q=2 k=4 q=8.
///                bits 8-15 en passant target square (0 = none). bits 16-31 halfmove clock.
///                bits 48-53 white king square. bits 56-61 black king square.
///         move   uint16: from | to << 6 | promo << 12, promo 0 none or 2 N, 3 B, 4 R, 5 Q.
///                Castling is the king moving two squares (e1g1, e1c1, e8g8, e8c8).
contract ChessEngine is IMateVerifier {
    uint256 public constant START_BOARD = 0xcabedbac99999999000000000000000000000000000000001111111142365324;
    uint256 public constant START_META = 0x3c0400000000001e;

    /// @notice What a replayed transcript leaves on the board.
    struct Outcome {
        uint256 board;
        uint256 meta;
        uint256 plies;
        bool inCheck; // side to move is in check
        bool hasLegalMove; // side to move has at least one legal move
        bool insufficientWhite; // white cannot mate by any sequence (python-chess semantics)
        bool insufficientBlack;
        uint256 repetitions; // occurrences of the final position, counting itself
    }

    error IllegalMove(uint256 ply, uint16 move);
    error GameAlreadyOver(uint256 ply);
    error BadTranscript();
    error BadPosition();

    // ------------------------------------------------------------------ public API

    function startPosition() external pure returns (uint256 board, uint256 meta) {
        return (START_BOARD, START_META);
    }

    /// @notice True when `move` is legal for the side to move.
    function isLegal(uint256 board, uint256 meta, uint16 move) external pure returns (bool ok) {
        (ok,,,) = _try(board, meta, move);
    }

    /// @notice Apply a legal move. Reverts with IllegalMove(0, move) otherwise.
    function applyMove(uint256 board, uint256 meta, uint16 move)
        external
        pure
        returns (uint256 newBoard, uint256 newMeta, bool capture)
    {
        bool ok;
        (ok, newBoard, newMeta, capture) = _try(board, meta, move);
        if (!ok) revert IllegalMove(0, move);
    }

    /// @notice The state of the side to move.
    function status(uint256 board, uint256 meta)
        public
        pure
        returns (bool inCheck, bool hasLegalMove, bool insufficientWhite, bool insufficientBlack)
    {
        uint256 side = meta & 1;
        inCheck = _attacked(board, _king(meta, side), side ^ 1);
        (, uint256 n) = _gen(board, meta, true);
        hasLegalMove = n != 0;
        (insufficientWhite, insufficientBlack) = _insufficient(board);
    }

    /// @notice Every legal move for the side to move.
    function legalMoves(uint256 board, uint256 meta) external pure returns (uint16[] memory moves) {
        uint256 n;
        (moves, n) = _gen(board, meta, false);
        assembly {
            mstore(moves, n)
        }
    }

    /// @notice Repetition key: pieces, side to move, castling rights and a legal en passant square.
    function positionKey(uint256 board, uint256 meta) external pure returns (bytes32) {
        return _key(board, meta);
    }

    /// @notice Material in pawn units (P1 N3 B3 R5 Q9) for each side.
    function material(uint256 board) external pure returns (uint256 white, uint256 black) {
        return _material(board);
    }

    /// @notice The material balance in pawn units (side to move minus the other side) after the
    ///         best immediate reply of the side to move. A line where this stays negative leaves
    ///         the side to move down material whatever it plays next. Returns type(int256).min
    ///         when the side to move has no legal move.
    function bestReplyBalance(uint256 board, uint256 meta) external pure returns (int256 best) {
        (uint16[] memory moves, uint256 n) = _gen(board, meta, false);
        best = type(int256).min;
        uint256 side = meta & 1;
        for (uint256 i; i < n; ++i) {
            (, uint256 nb,,) = _try(board, meta, moves[i]);
            (uint256 w, uint256 b) = _material(nb);
            int256 bal = side == 0 ? int256(w) - int256(b) : int256(b) - int256(w);
            if (bal > best) best = bal;
        }
    }

    function _material(uint256 board) internal pure returns (uint256 white, uint256 black) {
        unchecked {
            for (uint256 s; s < 64; ++s) {
                uint256 p = (board >> (s << 2)) & 15;
                if (p == 0) continue;
                uint256 t = p & 7;
                uint256 v = t == 1 ? 1 : t == 2 || t == 3 ? 3 : t == 4 ? 5 : t == 5 ? 9 : 0;
                if (p >> 3 == 0) white += v;
                else black += v;
            }
        }
    }

    /// @notice Replay a transcript from a position. Each ply is `stride` bytes and begins with the
    ///         big-endian uint16 move, so a 6-byte (move, clock) transcript can be passed as is.
    ///         Reverts on an illegal move, or on a move played after the game already ended by the
    ///         seventy-five move rule or by insufficient material (reached by a capture or a
    ///         promotion).
    function replay(uint256 board, uint256 meta, bytes calldata transcript, uint256 stride)
        public
        pure
        returns (Outcome memory o)
    {
        if (stride < 2 || transcript.length % stride != 0) revert BadTranscript();
        uint256 n = transcript.length / stride;
        bytes32[] memory keys = new bytes32[](n + 1);
        keys[0] = _key(board, meta);
        uint256 lastZero;
        unchecked {
            for (uint256 i; i < n; ++i) {
                if ((meta >> 16) & 0xFFFF >= 150) revert GameAlreadyOver(i);
                uint256 off = i * stride;
                uint256 mv = (uint256(uint8(transcript[off])) << 8) | uint256(uint8(transcript[off + 1]));
                (bool ok, uint256 nb, uint256 nm, bool cap) = _try(board, meta, mv);
                if (!ok) revert IllegalMove(i, uint16(mv));
                board = nb;
                meta = nm;
                if ((meta >> 16) & 0xFFFF == 0) lastZero = i + 1;
                if ((cap || ((mv >> 12) & 7) != 0) && i + 1 < n) {
                    (bool iw, bool ib) = _insufficient(board);
                    if (iw && ib) revert GameAlreadyOver(i + 1);
                }
                keys[i + 1] = _key(board, meta);
            }
            bytes32 fin = keys[n];
            uint256 reps;
            for (uint256 j = lastZero; j <= n; ++j) {
                if (keys[j] == fin) ++reps;
            }
            o.repetitions = reps;
        }
        o.board = board;
        o.meta = meta;
        o.plies = n;
        (o.inCheck, o.hasLegalMove, o.insufficientWhite, o.insufficientBlack) = status(board, meta);
    }

    /// @notice Convert the puzzle format (one byte per square in two words) into engine form.
    ///         Castling rights and en passant are empty. Reverts unless there is exactly one king
    ///         per side and every byte is a valid piece code.
    function fromPacked(bytes32 b0, bytes32 b1, bool whiteToMove) external pure returns (uint256, uint256) {
        (uint256 b, uint256 m, bool ok) = _fromPacked(b0, b1, whiteToMove);
        if (!ok) revert BadPosition();
        return (b, m);
    }

    /// @inheritdoc IMateVerifier
    function isMate(bytes32[2] calldata board, uint8 from, uint8 to, uint8 promo, bool whiteToMove)
        external
        pure
        returns (bool)
    {
        (uint256 b, uint256 m, bool okPos) = _fromPacked(board[0], board[1], whiteToMove);
        if (!okPos || from > 63 || to > 63) return false;
        if (promo != 0) {
            if (whiteToMove ? (promo < 2 || promo > 5) : (promo < 10 || promo > 13)) return false;
        }
        uint256 mv = uint256(from) | (uint256(to) << 6) | ((uint256(promo) & 7) << 12);
        (bool ok, uint256 nb, uint256 nm,) = _try(b, m, mv);
        if (!ok) return false;
        uint256 side = nm & 1;
        if (!_attacked(nb, _king(nm, side), side ^ 1)) return false;
        (, uint256 cnt) = _gen(nb, nm, true);
        return cnt == 0;
    }

    // ------------------------------------------------------------------ board primitives

    function _pc(uint256 b, uint256 s) internal pure returns (uint256) {
        return (b >> (s << 2)) & 15;
    }

    function _set(uint256 b, uint256 s, uint256 p) internal pure returns (uint256) {
        uint256 sh = s << 2;
        return (b & ~(uint256(15) << sh)) | (p << sh);
    }

    function _king(uint256 m, uint256 side) internal pure returns (uint256) {
        return side == 0 ? (m >> 48) & 63 : (m >> 56) & 63;
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) {
        return a < b ? a : b;
    }

    function _dist(uint256 a, uint256 b) private pure returns (uint256) {
        return a > b ? a - b : b - a;
    }

    // ------------------------------------------------------------------ attacks

    /// @dev Is square `sq` attacked by side `by` (0 white, 1 black).
    function _attacked(uint256 b, uint256 sq, uint256 by) internal pure returns (bool) {
        unchecked {
            uint256 r = sq >> 3;
            uint256 f = sq & 7;
            uint256 c = by << 3;
            if (by == 0) {
                if (r > 0) {
                    if (f > 0 && _pc(b, sq - 9) == 1) return true;
                    if (f < 7 && _pc(b, sq - 7) == 1) return true;
                }
            } else if (r < 7) {
                if (f > 0 && _pc(b, sq + 7) == 9) return true;
                if (f < 7 && _pc(b, sq + 9) == 9) return true;
            }
            uint256 n = 2 | c;
            if (r < 7) {
                if (f < 6 && _pc(b, sq + 10) == n) return true;
                if (f > 1 && _pc(b, sq + 6) == n) return true;
                if (r < 6) {
                    if (f < 7 && _pc(b, sq + 17) == n) return true;
                    if (f > 0 && _pc(b, sq + 15) == n) return true;
                }
            }
            if (r > 0) {
                if (f < 6 && _pc(b, sq - 6) == n) return true;
                if (f > 1 && _pc(b, sq - 10) == n) return true;
                if (r > 1) {
                    if (f < 7 && _pc(b, sq - 15) == n) return true;
                    if (f > 0 && _pc(b, sq - 17) == n) return true;
                }
            }
            uint256 k = 6 | c;
            if (r < 7) {
                if (_pc(b, sq + 8) == k) return true;
                if (f > 0 && _pc(b, sq + 7) == k) return true;
                if (f < 7 && _pc(b, sq + 9) == k) return true;
            }
            if (r > 0) {
                if (_pc(b, sq - 8) == k) return true;
                if (f > 0 && _pc(b, sq - 9) == k) return true;
                if (f < 7 && _pc(b, sq - 7) == k) return true;
            }
            if (f > 0 && _pc(b, sq - 1) == k) return true;
            if (f < 7 && _pc(b, sq + 1) == k) return true;
            uint256 q = 5 | c;
            uint256 rk = 4 | c;
            uint256 bi = 3 | c;
            if (_ray(b, sq, 8, true, 7 - r, rk, q)) return true;
            if (_ray(b, sq, 8, false, r, rk, q)) return true;
            if (_ray(b, sq, 1, true, 7 - f, rk, q)) return true;
            if (_ray(b, sq, 1, false, f, rk, q)) return true;
            if (_ray(b, sq, 9, true, _min(7 - r, 7 - f), bi, q)) return true;
            if (_ray(b, sq, 7, true, _min(7 - r, f), bi, q)) return true;
            if (_ray(b, sq, 7, false, _min(r, 7 - f), bi, q)) return true;
            if (_ray(b, sq, 9, false, _min(r, f), bi, q)) return true;
            return false;
        }
    }

    /// @dev First piece along a ray of `n` steps; true if it is `a1` or `a2`.
    function _ray(uint256 b, uint256 sq, uint256 mag, bool up, uint256 n, uint256 a1, uint256 a2)
        private
        pure
        returns (bool)
    {
        unchecked {
            for (uint256 i; i < n; ++i) {
                sq = up ? sq + mag : sq - mag;
                uint256 p = (b >> (sq << 2)) & 15;
                if (p != 0) return p == a1 || p == a2;
            }
            return false;
        }
    }

    // ------------------------------------------------------------------ move validation

    /// @dev Validate and apply. Never reverts; ok is false for any illegal or malformed move.
    function _try(uint256 b, uint256 m, uint256 mv)
        internal
        pure
        returns (bool ok, uint256 nb, uint256 nm, bool capture)
    {
        unchecked {
            if (mv >> 15 != 0) return (false, 0, 0, false);
            uint256 from = mv & 63;
            uint256 to = (mv >> 6) & 63;
            uint256 promo = (mv >> 12) & 7;
            if (from == to) return (false, 0, 0, false);
            uint256 side = m & 1;
            uint256 p = _pc(b, from);
            if (p == 0 || (p >> 3) != side) return (false, 0, 0, false);
            uint256 t = p & 7;
            if (t == 0 || t == 7) return (false, 0, 0, false);
            uint256 cap = _pc(b, to);
            if (cap != 0 && ((cap >> 3) == side || (cap & 7) == 6)) return (false, 0, 0, false);
            capture = cap != 0;
            bool zeroing = capture;
            uint256 newEp;
            uint256 rights = (m >> 1) & 15;
            uint256 wk = (m >> 48) & 63;
            uint256 bk = (m >> 56) & 63;
            nb = b;
            if (t == 1) {
                zeroing = true;
                (bool pok, uint256 epSq, bool epCap) = _pawnMove(b, m, from, to, promo, side, cap);
                if (!pok) return (false, 0, 0, false);
                newEp = epSq;
                if (epCap) {
                    nb = _set(nb, side == 0 ? to - 8 : to + 8, 0);
                    capture = true;
                }
                nb = _set(_set(nb, from, 0), to, promo != 0 ? (promo | (side << 3)) : p);
            } else {
                if (promo != 0) return (false, 0, 0, false);
                if (t == 6) {
                    (bool kok, uint256 rookFrom, uint256 rookTo) = _kingMove(b, from, to, side, rights);
                    if (!kok) return (false, 0, 0, false);
                    if (rookFrom != rookTo) nb = _set(_set(nb, rookFrom, 0), rookTo, 4 | (side << 3));
                    if (side == 0) {
                        wk = to;
                        rights &= 12;
                    } else {
                        bk = to;
                        rights &= 3;
                    }
                } else if (t == 2) {
                    if (!_knightOk(from, to)) return (false, 0, 0, false);
                } else if (!_sliderOk(b, from, to, t)) {
                    return (false, 0, 0, false);
                }
                nb = _set(_set(nb, from, 0), to, p);
            }
            if (from == 0 || to == 0) rights &= 13;
            if (from == 7 || to == 7) rights &= 14;
            if (from == 56 || to == 56) rights &= 7;
            if (from == 63 || to == 63) rights &= 11;
            if (_attacked(nb, side == 0 ? wk : bk, side ^ 1)) return (false, 0, 0, false);
            uint256 hm = zeroing ? 0 : ((m >> 16) & 0xFFFF) + 1;
            if (hm > 0xFFFF) hm = 0xFFFF;
            nm = (side ^ 1) | (rights << 1) | (newEp << 8) | (hm << 16) | (wk << 48) | (bk << 56);
            ok = true;
        }
    }

    /// @dev Pawn geometry. Returns (ok, en passant square created, is en passant capture).
    function _pawnMove(uint256 b, uint256 m, uint256 from, uint256 to, uint256 promo, uint256 side, uint256 cap)
        private
        pure
        returns (bool, uint256, bool)
    {
        unchecked {
            uint256 fr = from >> 3;
            uint256 tr = to >> 3;
            uint256 ff = from & 7;
            uint256 tf = to & 7;
            if (tr == (side == 0 ? 7 : 0)) {
                if (promo < 2 || promo > 5) return (false, 0, false);
            } else if (promo != 0) {
                return (false, 0, false);
            }
            bool step = side == 0 ? tr == fr + 1 : tr + 1 == fr;
            if (step) {
                if (tf == ff) return (cap == 0, 0, false);
                if (tf + 1 == ff || ff + 1 == tf) {
                    if (cap != 0) return (true, 0, false);
                    uint256 ep = (m >> 8) & 0xFF;
                    if (ep != 0 && to == ep && _pc(b, side == 0 ? to - 8 : to + 8) == (side == 0 ? 9 : 1)) {
                        return (true, 0, true);
                    }
                }
                return (false, 0, false);
            }
            if (tf != ff || cap != 0) return (false, 0, false);
            if (side == 0) {
                if (fr == 1 && tr == 3 && _pc(b, from + 8) == 0) return (true, from + 8, false);
            } else if (fr == 6 && tr == 4 && _pc(b, from - 8) == 0) {
                return (true, from - 8, false);
            }
            return (false, 0, false);
        }
    }

    /// @dev King step or castling. For castling also returns the rook's from and to squares.
    function _kingMove(uint256 b, uint256 from, uint256 to, uint256 side, uint256 rights)
        private
        pure
        returns (bool, uint256, uint256)
    {
        unchecked {
            uint256 dr = _dist(from >> 3, to >> 3);
            uint256 df = _dist(from & 7, to & 7);
            if (dr <= 1 && df <= 1) return (true, 0, 0);
            uint256 home = side == 0 ? 4 : 60;
            if (from != home || dr != 0 || df != 2) return (false, 0, 0);
            uint256 enemy = side ^ 1;
            uint256 rook = 4 | (side << 3);
            if (to == home + 2) {
                if (rights & (side == 0 ? 1 : 4) == 0) return (false, 0, 0);
                if (_pc(b, home + 3) != rook || _pc(b, home + 1) != 0 || _pc(b, home + 2) != 0) return (false, 0, 0);
                if (_attacked(b, home, enemy) || _attacked(b, home + 1, enemy) || _attacked(b, home + 2, enemy)) {
                    return (false, 0, 0);
                }
                return (true, home + 3, home + 1);
            }
            if (rights & (side == 0 ? 2 : 8) == 0) return (false, 0, 0);
            if (
                _pc(b, home - 4) != rook || _pc(b, home - 1) != 0 || _pc(b, home - 2) != 0
                    || _pc(b, home - 3) != 0
            ) return (false, 0, 0);
            if (_attacked(b, home, enemy) || _attacked(b, home - 1, enemy) || _attacked(b, home - 2, enemy)) {
                return (false, 0, 0);
            }
            return (true, home - 4, home - 1);
        }
    }

    function _knightOk(uint256 from, uint256 to) private pure returns (bool) {
        uint256 dr = _dist(from >> 3, to >> 3);
        uint256 df = _dist(from & 7, to & 7);
        return (dr == 1 && df == 2) || (dr == 2 && df == 1);
    }

    /// @dev Bishop (3), rook (4) or queen (5) geometry with a clear path.
    function _sliderOk(uint256 b, uint256 from, uint256 to, uint256 t) private pure returns (bool) {
        unchecked {
            uint256 fr = from >> 3;
            uint256 ff = from & 7;
            uint256 tr = to >> 3;
            uint256 tf = to & 7;
            uint256 dr = _dist(fr, tr);
            uint256 df = _dist(ff, tf);
            bool orth = (dr == 0) != (df == 0);
            bool diag = dr != 0 && dr == df;
            if (t == 3) {
                if (!diag) return false;
            } else if (t == 4) {
                if (!orth) return false;
            } else if (!orth && !diag) {
                return false;
            }
            uint256 stepSize;
            if (dr == 0) stepSize = 1;
            else if (df == 0) stepSize = 8;
            else stepSize = ((tr > fr) == (tf > ff)) ? 9 : 7;
            uint256 lo = from < to ? from : to;
            uint256 hi = from < to ? to : from;
            for (uint256 s = lo + stepSize; s < hi; s += stepSize) {
                if (_pc(b, s) != 0) return false;
            }
            return true;
        }
    }

    // ------------------------------------------------------------------ generation

    /// @dev Legal moves for the side to move. With `first` it stops at the first legal move and
    ///      returns an empty list with count 1.
    function _gen(uint256 b, uint256 m, bool first) internal pure returns (uint16[] memory list, uint256 count) {
        list = new uint16[](first ? 0 : 256);
        uint256 side = m & 1;
        unchecked {
            for (uint256 sq; sq < 64; ++sq) {
                uint256 p = (b >> (sq << 2)) & 15;
                if (p == 0 || (p >> 3) != side) continue;
                uint256 t = p & 7;
                bool found;
                if (t == 1) (count, found) = _genPawn(b, m, sq, side, list, count, first);
                else if (t == 2) (count, found) = _genKnight(b, m, sq, list, count, first);
                else if (t == 6) (count, found) = _genKing(b, m, sq, side, list, count, first);
                else (count, found) = _genSlider(b, m, sq, t, list, count, first);
                if (found) return (list, count);
            }
        }
    }

    function _add(uint256 b, uint256 m, uint256 mv, uint16[] memory list, uint256 count, bool first)
        private
        pure
        returns (uint256, bool)
    {
        (bool ok,,,) = _try(b, m, mv);
        if (!ok) return (count, false);
        if (first) return (count + 1, true);
        list[count] = uint16(mv);
        return (count + 1, false);
    }

    function _genPawn(uint256 b, uint256 m, uint256 sq, uint256 side, uint16[] memory list, uint256 count, bool first)
        private
        pure
        returns (uint256, bool)
    {
        unchecked {
            uint256 r = sq >> 3;
            uint256 f = sq & 7;
            uint256[4] memory tg;
            uint256 nt;
            if (side == 0) {
                if (r == 7) return (count, false);
                tg[nt++] = sq + 8;
                if (r == 1) tg[nt++] = sq + 16;
                if (f > 0) tg[nt++] = sq + 7;
                if (f < 7) tg[nt++] = sq + 9;
            } else {
                if (r == 0) return (count, false);
                tg[nt++] = sq - 8;
                if (r == 6) tg[nt++] = sq - 16;
                if (f > 0) tg[nt++] = sq - 9;
                if (f < 7) tg[nt++] = sq - 7;
            }
            bool promotes = side == 0 ? r == 6 : r == 1;
            bool found;
            for (uint256 i; i < nt; ++i) {
                uint256 base = sq | (tg[i] << 6);
                if (promotes) {
                    for (uint256 pr = 5; pr >= 2; --pr) {
                        (count, found) = _add(b, m, base | (pr << 12), list, count, first);
                        if (found) return (count, true);
                        if (first) break;
                    }
                } else {
                    (count, found) = _add(b, m, base, list, count, first);
                    if (found) return (count, true);
                }
            }
            return (count, false);
        }
    }

    function _genKnight(uint256 b, uint256 m, uint256 sq, uint16[] memory list, uint256 count, bool first)
        private
        pure
        returns (uint256, bool)
    {
        unchecked {
            uint256 r = sq >> 3;
            uint256 f = sq & 7;
            uint256[8] memory tg;
            uint256 nt;
            if (r < 7 && f < 6) tg[nt++] = sq + 10;
            if (r < 7 && f > 1) tg[nt++] = sq + 6;
            if (r < 6 && f < 7) tg[nt++] = sq + 17;
            if (r < 6 && f > 0) tg[nt++] = sq + 15;
            if (r > 0 && f < 6) tg[nt++] = sq - 6;
            if (r > 0 && f > 1) tg[nt++] = sq - 10;
            if (r > 1 && f < 7) tg[nt++] = sq - 15;
            if (r > 1 && f > 0) tg[nt++] = sq - 17;
            bool found;
            for (uint256 i; i < nt; ++i) {
                (count, found) = _add(b, m, sq | (tg[i] << 6), list, count, first);
                if (found) return (count, true);
            }
            return (count, false);
        }
    }

    function _genKing(uint256 b, uint256 m, uint256 sq, uint256 side, uint16[] memory list, uint256 count, bool first)
        private
        pure
        returns (uint256, bool)
    {
        unchecked {
            uint256 r = sq >> 3;
            uint256 f = sq & 7;
            uint256[10] memory tg;
            uint256 nt;
            if (r < 7) {
                tg[nt++] = sq + 8;
                if (f > 0) tg[nt++] = sq + 7;
                if (f < 7) tg[nt++] = sq + 9;
            }
            if (r > 0) {
                tg[nt++] = sq - 8;
                if (f > 0) tg[nt++] = sq - 9;
                if (f < 7) tg[nt++] = sq - 7;
            }
            if (f > 0) tg[nt++] = sq - 1;
            if (f < 7) tg[nt++] = sq + 1;
            uint256 home = side == 0 ? 4 : 60;
            uint256 rights = (m >> 1) & 15;
            if (sq == home) {
                if (rights & (side == 0 ? 1 : 4) != 0) tg[nt++] = home + 2;
                if (rights & (side == 0 ? 2 : 8) != 0) tg[nt++] = home - 2;
            }
            bool found;
            for (uint256 i; i < nt; ++i) {
                (count, found) = _add(b, m, sq | (tg[i] << 6), list, count, first);
                if (found) return (count, true);
            }
            return (count, false);
        }
    }

    function _genSlider(uint256 b, uint256 m, uint256 sq, uint256 t, uint16[] memory list, uint256 count, bool first)
        private
        pure
        returns (uint256, bool)
    {
        unchecked {
            uint256 r = sq >> 3;
            uint256 f = sq & 7;
            bool found;
            if (t != 3) {
                (count, found) = _slide(b, m, sq, 8, true, 7 - r, list, count, first);
                if (found) return (count, true);
                (count, found) = _slide(b, m, sq, 8, false, r, list, count, first);
                if (found) return (count, true);
                (count, found) = _slide(b, m, sq, 1, true, 7 - f, list, count, first);
                if (found) return (count, true);
                (count, found) = _slide(b, m, sq, 1, false, f, list, count, first);
                if (found) return (count, true);
            }
            if (t != 4) {
                (count, found) = _slide(b, m, sq, 9, true, _min(7 - r, 7 - f), list, count, first);
                if (found) return (count, true);
                (count, found) = _slide(b, m, sq, 7, true, _min(7 - r, f), list, count, first);
                if (found) return (count, true);
                (count, found) = _slide(b, m, sq, 7, false, _min(r, 7 - f), list, count, first);
                if (found) return (count, true);
                (count, found) = _slide(b, m, sq, 9, false, _min(r, f), list, count, first);
                if (found) return (count, true);
            }
            return (count, false);
        }
    }

    function _slide(
        uint256 b,
        uint256 m,
        uint256 sq,
        uint256 mag,
        bool up,
        uint256 n,
        uint16[] memory list,
        uint256 count,
        bool first
    ) private pure returns (uint256, bool) {
        unchecked {
            uint256 side = m & 1;
            uint256 to = sq;
            bool found;
            for (uint256 i; i < n; ++i) {
                to = up ? to + mag : to - mag;
                uint256 p = (b >> (to << 2)) & 15;
                if (p != 0 && (p >> 3) == side) break;
                (count, found) = _add(b, m, sq | (to << 6), list, count, first);
                if (found) return (count, true);
                if (p != 0) break;
            }
            return (count, false);
        }
    }

    // ------------------------------------------------------------------ draws and keys

    /// @dev python-chess has_insufficient_material for each color.
    function _insufficient(uint256 b) internal pure returns (bool white, bool black) {
        uint256 c;
        unchecked {
            for (uint256 s; s < 64; ++s) {
                uint256 p = (b >> (s << 2)) & 15;
                if (p == 0) continue;
                uint256 col = p >> 3;
                uint256 t = p & 7;
                c += (uint256(1) << (((col << 3) + t) << 3)) + (uint256(1) << ((col << 3) << 3));
                if (t == 3) c += uint256(1) << ((16 + (((s >> 3) + (s & 7)) & 1)) << 3);
            }
        }
        white = _insufficientFor(c, 0);
        black = _insufficientFor(c, 1);
    }

    function _cnt(uint256 c, uint256 col, uint256 t) private pure returns (uint256) {
        return (c >> (((col << 3) + t) << 3)) & 0xFF;
    }

    function _insufficientFor(uint256 c, uint256 col) private pure returns (bool) {
        uint256 opp = col ^ 1;
        if (_cnt(c, col, 1) + _cnt(c, col, 4) + _cnt(c, col, 5) != 0) return false;
        if (_cnt(c, col, 2) != 0) {
            return _cnt(c, col, 0) <= 2
                && _cnt(c, opp, 1) + _cnt(c, opp, 2) + _cnt(c, opp, 3) + _cnt(c, opp, 4) == 0;
        }
        if (_cnt(c, col, 3) != 0) {
            uint256 dark = (c >> (16 << 3)) & 0xFF;
            uint256 light = (c >> (17 << 3)) & 0xFF;
            return (dark == 0 || light == 0) && _cnt(c, 0, 1) + _cnt(c, 1, 1) == 0
                && _cnt(c, 0, 2) + _cnt(c, 1, 2) == 0;
        }
        return true;
    }

    /// @dev The en passant square only when a legal en passant capture exists.
    function _epLegal(uint256 b, uint256 m) private pure returns (uint256) {
        uint256 ep = (m >> 8) & 0xFF;
        if (ep == 0) return 0;
        unchecked {
            uint256 f = ep & 7;
            if (m & 1 == 0) {
                if (f > 0 && _pc(b, ep - 9) == 1) {
                    (bool ok,,,) = _try(b, m, (ep - 9) | (ep << 6));
                    if (ok) return ep;
                }
                if (f < 7 && _pc(b, ep - 7) == 1) {
                    (bool ok,,,) = _try(b, m, (ep - 7) | (ep << 6));
                    if (ok) return ep;
                }
            } else {
                if (f > 0 && _pc(b, ep + 7) == 9) {
                    (bool ok,,,) = _try(b, m, (ep + 7) | (ep << 6));
                    if (ok) return ep;
                }
                if (f < 7 && _pc(b, ep + 9) == 9) {
                    (bool ok,,,) = _try(b, m, (ep + 9) | (ep << 6));
                    if (ok) return ep;
                }
            }
        }
        return 0;
    }

    function _key(uint256 b, uint256 m) internal pure returns (bytes32) {
        return keccak256(abi.encode(b, (m & 31) | (_epLegal(b, m) << 8)));
    }

    // ------------------------------------------------------------------ puzzle format

    function _fromPacked(bytes32 b0, bytes32 b1, bool whiteToMove)
        internal
        pure
        returns (uint256 b, uint256 m, bool ok)
    {
        uint256 w0 = uint256(b0);
        uint256 w1 = uint256(b1);
        uint256 wk;
        uint256 bk;
        uint256 wkN;
        uint256 bkN;
        unchecked {
            for (uint256 i; i < 64; ++i) {
                uint256 p = i < 32 ? (w0 >> (8 * (31 - i))) & 0xFF : (w1 >> (8 * (63 - i))) & 0xFF;
                if (p == 0) continue;
                if (p > 14 || (p & 7) == 0 || (p & 7) == 7) return (0, 0, false);
                b |= p << (i << 2);
                if (p == 6) {
                    wk = i;
                    ++wkN;
                } else if (p == 14) {
                    bk = i;
                    ++bkN;
                }
            }
        }
        if (wkN != 1 || bkN != 1) return (0, 0, false);
        m = (whiteToMove ? 0 : 1) | (wk << 48) | (bk << 56);
        ok = true;
    }
}
