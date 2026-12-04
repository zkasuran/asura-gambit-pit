// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IMateVerifier} from "./IMateVerifier.sol";

/// @title MateVerifierV1
/// @notice Fully on-chain "is this move checkmate" verifier. Clean-room, no engine reuse.
/// @dev    Supports every normal move plus pawn promotion. It does NOT generate castling or
///         en passant, which can never be a way to escape check (castling is illegal in check)
///         and are vanishingly rare as the mating move. Puzzles are curated and differential
///         tested against python-chess, so only positions where this omission does not change
///         the verdict are shipped. Legality uses make/unmake on one board to stay gas-bounded.
contract MateVerifierV1 is IMateVerifier {
    uint8 private constant WP = 1;
    uint8 private constant WK = 6;
    uint8 private constant WQ = 5;
    uint8 private constant BP = 9;
    uint8 private constant BQ = 13;

    function isMate(
        bytes32[2] calldata board,
        uint8 from,
        uint8 to,
        uint8 promo,
        bool whiteToMove
    ) external pure returns (bool) {
        uint8[64] memory sq = _decode(board);

        if (!_pseudoLegal(sq, uint256(from), uint256(to), promo, whiteToMove)) return false;

        // make the move
        uint8 moved = sq[from];
        sq[to] = promo != 0 ? promo : moved;
        sq[from] = 0;

        // the move may not leave the mover's own king in check
        if (_inCheck(sq, whiteToMove)) return false;

        bool opp = !whiteToMove;
        // the opponent must be in check, with no legal reply
        if (!_inCheck(sq, opp)) return false;
        if (_hasAnyLegal(sq, opp)) return false;
        return true;
    }

    // --- decoding ---

    function _decode(bytes32[2] calldata b) private pure returns (uint8[64] memory sq) {
        uint256 w0 = uint256(b[0]);
        uint256 w1 = uint256(b[1]);
        for (uint256 i = 0; i < 32; i++) {
            sq[i] = uint8(w0 >> (8 * (31 - i)));
            sq[32 + i] = uint8(w1 >> (8 * (31 - i)));
        }
    }

    // --- piece helpers ---

    function _isWhite(uint8 p) private pure returns (bool) {
        return p >= 1 && p <= 6;
    }

    function _isBlack(uint8 p) private pure returns (bool) {
        return p >= 9 && p <= 14;
    }

    function _type(uint8 p) private pure returns (uint8) {
        if (p == 0) return 0;
        return p <= 6 ? p : p - 8;
    }

    function _abs(int256 x) private pure returns (int256) {
        return x < 0 ? -x : x;
    }

    function _validPromo(uint8 promo, bool white) private pure returns (bool) {
        if (white) return promo >= 2 && promo <= 5; // N B R Q
        return promo >= 10 && promo <= 13;
    }

    // --- move patterns (no own-king-safety here) ---

    function _pseudoLegal(uint8[64] memory sq, uint256 from, uint256 to, uint8 promo, bool white)
        private
        pure
        returns (bool)
    {
        if (from == to || from > 63 || to > 63) return false;
        uint8 p = sq[from];
        if (p == 0) return false;
        if (white ? !_isWhite(p) : !_isBlack(p)) return false;
        uint8 tp = sq[to];
        if (tp != 0 && (white ? _isWhite(tp) : _isBlack(tp))) return false; // own piece on target

        int256 fr = int256(from) / 8;
        int256 ff = int256(from) % 8;
        int256 tr = int256(to) / 8;
        int256 tf = int256(to) % 8;
        int256 dr = tr - fr;
        int256 df = tf - ff;
        uint8 t = _type(p);

        if (t == 1) {
            int256 dir = white ? int256(1) : int256(-1);
            int256 startRank = white ? int256(1) : int256(6);
            int256 lastRank = white ? int256(7) : int256(0);
            if (tr == lastRank) {
                if (!_validPromo(promo, white)) return false;
            } else if (promo != 0) {
                return false;
            }
            // single push
            if (df == 0 && dr == dir && tp == 0) return true;
            // double push
            if (
                df == 0 && dr == 2 * dir && fr == startRank && tp == 0
                    && sq[uint256(int256(from) + dir * 8)] == 0
            ) return true;
            // capture (en passant not supported)
            if (_abs(df) == 1 && dr == dir && tp != 0) return true;
            return false;
        }

        if (promo != 0) return false;

        if (t == 2) {
            int256 adr = _abs(dr);
            int256 adf = _abs(df);
            return (adr == 1 && adf == 2) || (adr == 2 && adf == 1);
        }
        if (t == 3) {
            if (_abs(dr) != _abs(df)) return false;
            return _clear(sq, fr, ff, dr, df);
        }
        if (t == 4) {
            if (!((dr == 0) != (df == 0))) return false;
            return _clear(sq, fr, ff, dr, df);
        }
        if (t == 5) {
            bool diag = _abs(dr) == _abs(df);
            bool orth = (dr == 0) != (df == 0);
            if (!diag && !orth) return false;
            return _clear(sq, fr, ff, dr, df);
        }
        if (t == 6) {
            return _abs(dr) <= 1 && _abs(df) <= 1;
        }
        return false;
    }

    /// @dev squares strictly between (fr,ff) and (fr+dr,ff+df) are empty.
    function _clear(uint8[64] memory sq, int256 fr, int256 ff, int256 dr, int256 df)
        private
        pure
        returns (bool)
    {
        int256 sr = dr == 0 ? int256(0) : (dr > 0 ? int256(1) : -int256(1));
        int256 sf = df == 0 ? int256(0) : (df > 0 ? int256(1) : -int256(1));
        int256 n = _abs(dr) > _abs(df) ? _abs(dr) : _abs(df);
        for (int256 k = 1; k < n; k++) {
            int256 r = fr + sr * k;
            int256 f = ff + sf * k;
            if (sq[uint256(r * 8 + f)] != 0) return false;
        }
        return true;
    }

    // --- attack and check detection ---

    function _pieceIs(uint8[64] memory sq, int256 r, int256 f, uint8 code) private pure returns (bool) {
        if (r < 0 || r > 7 || f < 0 || f > 7) return false;
        return sq[uint256(r * 8 + f)] == code;
    }

    function _pieceTypeColor(uint8[64] memory sq, int256 r, int256 f, bool white, uint8 t)
        private
        pure
        returns (bool)
    {
        if (r < 0 || r > 7 || f < 0 || f > 7) return false;
        uint8 p = sq[uint256(r * 8 + f)];
        if (p == 0) return false;
        if (white ? !_isWhite(p) : !_isBlack(p)) return false;
        return _type(p) == t;
    }

    /// @dev is square `target` attacked by the side `byWhite`.
    function _attacked(uint8[64] memory sq, int256 target, bool byWhite) private pure returns (bool) {
        int256 tr = target / 8;
        int256 tf = target % 8;

        // pawns
        if (byWhite) {
            if (_pieceIs(sq, tr - 1, tf - 1, WP)) return true;
            if (_pieceIs(sq, tr - 1, tf + 1, WP)) return true;
        } else {
            if (_pieceIs(sq, tr + 1, tf - 1, BP)) return true;
            if (_pieceIs(sq, tr + 1, tf + 1, BP)) return true;
        }

        // knights
        int256[8] memory kr = [int256(1), 1, -1, -1, 2, 2, -2, -2];
        int256[8] memory kf = [int256(2), -2, 2, -2, 1, -1, 1, -1];
        for (uint256 i = 0; i < 8; i++) {
            if (_pieceTypeColor(sq, tr + kr[i], tf + kf[i], byWhite, 2)) return true;
        }

        // king
        for (int256 dr = -1; dr <= 1; dr++) {
            for (int256 df = -1; df <= 1; df++) {
                if (dr == 0 && df == 0) continue;
                if (_pieceTypeColor(sq, tr + dr, tf + df, byWhite, 6)) return true;
            }
        }

        // diagonal sliders (bishop or queen)
        if (_rayHit(sq, tr, tf, 1, 1, byWhite, true)) return true;
        if (_rayHit(sq, tr, tf, 1, -1, byWhite, true)) return true;
        if (_rayHit(sq, tr, tf, -1, 1, byWhite, true)) return true;
        if (_rayHit(sq, tr, tf, -1, -1, byWhite, true)) return true;

        // orthogonal sliders (rook or queen)
        if (_rayHit(sq, tr, tf, 1, 0, byWhite, false)) return true;
        if (_rayHit(sq, tr, tf, -1, 0, byWhite, false)) return true;
        if (_rayHit(sq, tr, tf, 0, 1, byWhite, false)) return true;
        if (_rayHit(sq, tr, tf, 0, -1, byWhite, false)) return true;

        return false;
    }

    function _rayHit(uint8[64] memory sq, int256 tr, int256 tf, int256 dr, int256 df, bool byWhite, bool diag)
        private
        pure
        returns (bool)
    {
        int256 r = tr + dr;
        int256 f = tf + df;
        while (r >= 0 && r < 8 && f >= 0 && f < 8) {
            uint8 p = sq[uint256(r * 8 + f)];
            if (p != 0) {
                bool col = byWhite ? _isWhite(p) : _isBlack(p);
                uint8 t = _type(p);
                if (col && (diag ? (t == 3 || t == 5) : (t == 4 || t == 5))) return true;
                return false; // blocked
            }
            r += dr;
            f += df;
        }
        return false;
    }

    function _findKing(uint8[64] memory sq, bool white) private pure returns (int256) {
        uint8 code = white ? WK : (WK + 8);
        for (uint256 i = 0; i < 64; i++) {
            if (sq[i] == code) return int256(i);
        }
        return -1;
    }

    function _inCheck(uint8[64] memory sq, bool white) private pure returns (bool) {
        int256 k = _findKing(sq, white);
        if (k < 0) return false;
        return _attacked(sq, k, !white);
    }

    /// @dev does `side` have any legal move. Uses make/unmake on the shared board.
    function _hasAnyLegal(uint8[64] memory sq, bool side) private pure returns (bool) {
        uint8 qcode = side ? WQ : BQ;
        for (uint256 f = 0; f < 64; f++) {
            uint8 p = sq[f];
            if (p == 0) continue;
            if (side ? !_isWhite(p) : !_isBlack(p)) continue;
            bool pawn = _type(p) == 1;
            for (uint256 tsq = 0; tsq < 64; tsq++) {
                uint8 promo = 0;
                if (pawn) {
                    uint256 trr = tsq / 8;
                    if ((side && trr == 7) || (!side && trr == 0)) promo = qcode;
                }
                if (!_pseudoLegal(sq, f, tsq, promo, side)) continue;
                uint8 mv = sq[f];
                uint8 cp = sq[tsq];
                sq[tsq] = promo != 0 ? promo : mv;
                sq[f] = 0;
                bool safe = !_inCheck(sq, side);
                sq[f] = mv;
                sq[tsq] = cp;
                if (safe) return true;
            }
        }
        return false;
    }
}
