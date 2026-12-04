// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {ChessEngine} from "../src/ChessEngine.sol";
import {Vectors} from "./Vectors.sol";
import {Vm} from "./Vm.sol";

/// @dev Exposes the engine internals so exhaustive checks avoid external-call overhead.
contract EngineHarness is ChessEngine {
    /// @dev Every move encoding accepted from squares holding a piece of the side to move:
    ///      all 64 targets with promo 0, plus promos 2..5 for pawns, plus bit-15 and promo 1/6/7
    ///      garbage on one target per piece. Returned in ascending order.
    function accepted(uint256 b, uint256 m) external pure returns (uint256[] memory out, uint256 junkAccepted) {
        out = new uint256[](256);
        uint256 n;
        uint256 side = m & 1;
        for (uint256 from; from < 64; ++from) {
            uint256 p = _pc(b, from);
            if (p == 0 || (p >> 3) != side) continue;
            // garbage encodings must never pass
            for (uint256 g; g < 4; ++g) {
                uint256 junk = g == 0 ? (1 << 15) : (g == 1 ? (1 << 12) : (g == 2 ? (6 << 12) : (7 << 12)));
                for (uint256 to; to < 64; ++to) {
                    (bool okJ,,,) = _try(b, m, from | (to << 6) | junk);
                    if (okJ) ++junkAccepted;
                }
            }
            for (uint256 promo; promo < 6; ++promo) {
                if (promo == 1) continue;
                if (promo != 0 && (p & 7) != 1) {
                    // a promotion code on a non-pawn is always illegal
                    for (uint256 to; to < 64; ++to) {
                        (bool okP,,,) = _try(b, m, from | (to << 6) | (promo << 12));
                        if (okP) ++junkAccepted;
                    }
                    continue;
                }
                for (uint256 to; to < 64; ++to) {
                    uint256 mv = from | (to << 6) | (promo << 12);
                    (bool ok,,,) = _try(b, m, mv);
                    if (ok) out[n++] = mv;
                }
            }
        }
        // insertion sort, n is small
        for (uint256 i = 1; i < n; ++i) {
            uint256 v = out[i];
            uint256 j = i;
            while (j > 0 && out[j - 1] > v) {
                out[j] = out[j - 1];
                --j;
            }
            out[j] = v;
        }
        assembly {
            mstore(out, n)
        }
    }

    function perft(uint256 b, uint256 m, uint256 depth) public pure returns (uint256 nodes) {
        (uint16[] memory list, uint256 n) = _gen(b, m, false);
        if (depth == 1) return n;
        for (uint256 i; i < n; ++i) {
            (, uint256 nb, uint256 nm,) = _try(b, m, list[i]);
            nodes += perft(nb, nm, depth - 1);
        }
    }
}

/// @notice Differential tests: the on-chain engine must agree with python-chess 1.11.2 on perft
///         counts, on the exact set of legal moves in edge-case positions, and on the final state
///         of complete random games. Vectors come from tools/gen_engine_vectors.py.
contract ChessEngineTest {
    Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    EngineHarness internal e;
    string internal json;

    error PerftMismatch(uint256 pos, uint256 depth, uint256 got, uint256 want);
    error LegalityMismatch(uint256 pos, uint256 index, uint256 got, uint256 want);
    error LegalityCount(uint256 pos, uint256 got, uint256 want);
    error GameMismatch(uint256 game, string field, uint256 got, uint256 want);
    error JunkAccepted(uint256 pos, uint256 count);

    function setUp() public {
        e = new EngineHarness();
        json = vm.readFile("test/vectors/engine.json");
    }

    function _k(string memory group, uint256 i, string memory field) internal pure returns (string memory) {
        return string.concat(".", group, "[", vm.toString(i), "].", field);
    }

    function testStartConstantsMatchPythonChess() public view {
        require(vm.parseJsonUint(json, _k("perft", 0, "board")) == e.START_BOARD(), "board");
        require(vm.parseJsonUint(json, _k("perft", 0, "meta")) == e.START_META(), "meta");
    }

    function testPerft() public view {
        uint256 n = vm.parseJsonUint(json, ".counts.perft");
        for (uint256 i; i < n; ++i) {
            uint256 b = vm.parseJsonUint(json, _k("perft", i, "board"));
            uint256 m = vm.parseJsonUint(json, _k("perft", i, "meta"));
            uint256[] memory counts = vm.parseJsonUintArray(json, _k("perft", i, "counts"));
            for (uint256 d; d < counts.length; ++d) {
                uint256 got = e.perft(b, m, d + 1);
                if (got != counts[d]) revert PerftMismatch(i, d + 1, got, counts[d]);
            }
        }
    }

    function testExhaustiveLegality() public view {
        uint256 n = vm.parseJsonUint(json, ".counts.legality");
        for (uint256 i; i < n; ++i) {
            uint256 b = vm.parseJsonUint(json, _k("legality", i, "board"));
            uint256 m = vm.parseJsonUint(json, _k("legality", i, "meta"));
            uint256[] memory want = vm.parseJsonUintArray(json, _k("legality", i, "moves"));
            (uint256[] memory got, uint256 junk) = e.accepted(b, m);
            if (junk != 0) revert JunkAccepted(i, junk);
            if (got.length != want.length) revert LegalityCount(i, got.length, want.length);
            for (uint256 j; j < got.length; ++j) {
                if (got[j] != want[j]) revert LegalityMismatch(i, j, got[j], want[j]);
            }
            // the generator must produce the same set
            uint16[] memory gen = e.legalMoves(b, m);
            if (gen.length != want.length) revert LegalityCount(i, gen.length, want.length);
            (, bool hasLegal,,) = e.status(b, m);
            require(hasLegal == (want.length != 0), "status.hasLegalMove");
        }
    }

    function testCompleteGames() public view {
        uint256 n = vm.parseJsonUint(json, ".counts.games");
        (uint256 sb, uint256 sm) = e.startPosition();
        for (uint256 i; i < n; ++i) {
            bytes memory moves = vm.parseJsonBytes(json, _k("games", i, "moves"));
            ChessEngine.Outcome memory o = e.replay(sb, sm, moves, 2);
            _eq(i, "plies", o.plies, vm.parseJsonUint(json, _k("games", i, "plies")));
            _eq(i, "board", o.board, vm.parseJsonUint(json, _k("games", i, "board")));
            _eq(i, "meta", o.meta, vm.parseJsonUint(json, _k("games", i, "meta")));
            _eq(i, "inCheck", _b(o.inCheck), _b(vm.parseJsonBool(json, _k("games", i, "inCheck"))));
            _eq(i, "hasLegal", _b(o.hasLegalMove), _b(vm.parseJsonBool(json, _k("games", i, "hasLegalMove"))));
            _eq(i, "insW", _b(o.insufficientWhite), _b(vm.parseJsonBool(json, _k("games", i, "insufficientWhite"))));
            _eq(i, "insB", _b(o.insufficientBlack), _b(vm.parseJsonBool(json, _k("games", i, "insufficientBlack"))));
            _eq(i, "reps", o.repetitions, vm.parseJsonUint(json, _k("games", i, "repetitions")));
        }
    }

    function testMovesAfterAutomaticEndAreRefused() public view {
        uint256 n = vm.parseJsonUint(json, ".counts.overrun");
        require(n > 0, "no overrun vectors");
        (uint256 sb, uint256 sm) = e.startPosition();
        for (uint256 i; i < n; ++i) {
            bytes memory moves = vm.parseJsonBytes(json, _k("overrun", i, "moves"));
            try e.replay(sb, sm, moves, 2) {
                revert("overrun accepted");
            } catch (bytes memory err) {
                require(bytes4(err) == ChessEngine.GameAlreadyOver.selector, "wrong error");
            }
        }
    }

    function testIllegalMoveReportsPly() public view {
        (uint256 sb, uint256 sm) = e.startPosition();
        // 1. e4 (e2e4 = 12 | 28<<6) then black tries e7e4 (52 | 28<<6), which is illegal
        bytes memory moves = abi.encodePacked(uint16(12 | (28 << 6)), uint16(52 | (28 << 6)));
        try e.replay(sb, sm, moves, 2) {
            revert("illegal accepted");
        } catch (bytes memory err) {
            require(keccak256(err) == keccak256(abi.encodeWithSelector(ChessEngine.IllegalMove.selector, 1, uint16(52 | (28 << 6)))), "error");
        }
    }

    function testStrideSkipsClockBytes() public view {
        (uint256 sb, uint256 sm) = e.startPosition();
        // fool's mate with 4-byte clocks after each move: f3 e5 g4 Qh4#
        bytes memory t = abi.encodePacked(
            uint16(13 | (21 << 6)), uint32(60000),
            uint16(52 | (36 << 6)), uint32(60000),
            uint16(14 | (30 << 6)), uint32(59000),
            uint16(59 | (31 << 6)), uint32(58000)
        );
        ChessEngine.Outcome memory o = e.replay(sb, sm, t, 6);
        require(o.plies == 4 && o.inCheck && !o.hasLegalMove, "fool's mate");
    }

    function testMateVerifierVectorsStillAgree() public view {
        Vectors.V[] memory vs = Vectors.all();
        for (uint256 i; i < vs.length; ++i) {
            bool got = e.isMate([vs[i].b0, vs[i].b1], vs[i].from, vs[i].to, vs[i].promo, vs[i].whiteToMove);
            require(got == vs[i].expected, string.concat("vector ", vm.toString(i)));
        }
    }

    function _b(bool v) internal pure returns (uint256) {
        return v ? 1 : 0;
    }

    function _eq(uint256 i, string memory field, uint256 got, uint256 want) internal pure {
        if (got != want) revert GameMismatch(i, field, got, want);
    }

    function _m(uint256 from, uint256 to, uint256 promo) internal pure returns (bytes2) {
        return bytes2(uint16(from | (to << 6) | (promo << 12)));
    }

    /// White king e1, white pawn a7, black king h8, white to move.
    function _kpk() internal view returns (uint256 b, uint256 m) {
        bytes32 b0 = bytes32(uint256(6) << (8 * (31 - 4))); // K on e1
        bytes32 b1 = bytes32((uint256(1) << (8 * (31 - 16))) | (uint256(14) << (8 * (31 - 31)))); // P a7, k h8
        return e.fromPacked(b0, b1, true);
    }

    /// A promotion that leaves both sides unable to mate ends the game, like a capture does.
    function testDeadPositionAfterAPromotionEndsTheReplay() public view {
        (uint256 b, uint256 m) = _kpk();
        bytes memory underpromote = abi.encodePacked(_m(48, 56, 2), _m(63, 54, 0)); // a8=N, Kg7
        try e.replay(b, m, underpromote, 2) {
            revert("move after a dead position accepted");
        } catch (bytes memory err) {
            require(bytes4(err) == ChessEngine.GameAlreadyOver.selector, "GameAlreadyOver");
        }
        ChessEngine.Outcome memory o = e.replay(b, m, abi.encodePacked(_m(48, 56, 2)), 2);
        require(o.insufficientWhite && o.insufficientBlack, "a8=N is a dead position");
        o = e.replay(b, m, abi.encodePacked(_m(48, 56, 5), _m(63, 54, 0)), 2); // a8=Q goes on
        require(o.plies == 2 && !o.insufficientWhite, "a8=Q keeps the game going");
    }

    /// The best material balance the side to move can reach with one reply.
    function testBestReplyBalance() public view {
        (uint256 sb, uint256 sm) = e.startPosition();
        bytes memory kga = abi.encodePacked(_m(12, 28, 0), _m(52, 36, 0), _m(13, 29, 0), _m(36, 29, 0));
        ChessEngine.Outcome memory o = e.replay(sb, sm, kga, 2);
        require(e.bestReplyBalance(o.board, o.meta) == -1, "after 2...exf4 white stays a pawn down");
        bytes memory scandi = abi.encodePacked(_m(12, 28, 0), _m(51, 35, 0), _m(28, 35, 0));
        o = e.replay(sb, sm, scandi, 2);
        require(e.bestReplyBalance(o.board, o.meta) == 0, "after 2.exd5 Qxd5 wins the pawn back");
    }
}

/// @notice Gas profile of a replay, for the README. Not a correctness test.
contract ChessEngineGasTest {
    Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    event log_named_uint(string key, uint256 val);

    function testGasReplayPerPly() public {
        ChessEngine e = new ChessEngine();
        string memory json = vm.readFile("test/vectors/engine.json");
        (uint256 sb, uint256 sm) = e.startPosition();
        uint256 n = vm.parseJsonUint(json, ".counts.games");
        uint256 totalGas;
        uint256 totalPlies;
        uint256 maxPerPly;
        for (uint256 i; i < n; ++i) {
            bytes memory moves =
                vm.parseJsonBytes(json, string.concat(".games[", vm.toString(i), "].moves"));
            uint256 g = gasleft();
            ChessEngine.Outcome memory o = e.replay(sb, sm, moves, 2);
            g -= gasleft();
            totalGas += g;
            totalPlies += o.plies;
            if (o.plies > 20 && g / o.plies > maxPerPly) maxPerPly = g / o.plies;
        }
        emit log_named_uint("games", n);
        emit log_named_uint("avg gas per ply", totalGas / totalPlies);
        emit log_named_uint("worst gas per ply (games > 20 plies)", maxPerPly);
    }
}
