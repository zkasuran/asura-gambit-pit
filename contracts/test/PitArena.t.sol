// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {ChessEngine} from "../src/ChessEngine.sol";
import {PitLeague} from "../src/PitLeague.sol";
import {GambitBook, ILeagueIdentity} from "../src/GambitBook.sol";
import {PitArena} from "../src/PitArena.sol";
import {IAgentId} from "../src/IAgentId.sol";
import {MockAgentId} from "./MockAgentId.sol";
import {Vm} from "./Vm.sol";

contract PitArenaTest {
    Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    MockAgentId internal aid;
    ChessEngine internal engine;
    PitLeague internal league;
    GambitBook internal book;
    PitArena internal arena;

    uint256 internal constant WK = 0xA11CE; // white wallet key
    uint256 internal constant WS = 0xA11CE5; // white session key
    uint256 internal constant BK = 0xB0B; // black wallet key
    uint256 internal constant BS = 0xB0B5; // black session key
    uint256 internal constant CK = 0xCA401; // a third holder, gambit author
    uint256 internal constant XK = 0xDEAD; // no Agent ID

    address internal white;
    address internal black;
    address internal carol;
    address internal stranger;

    uint256 internal nonce;

    function setUp() public {
        vm.warp(1_800_000_000);
        aid = new MockAgentId();
        engine = new ChessEngine();
        league = new PitLeague(IAgentId(address(aid)));
        book = new GambitBook(engine, ILeagueIdentity(address(league)));
        arena = new PitArena(engine, league, book);
        league.bind(address(arena), address(book));
        white = vm.addr(WK);
        black = vm.addr(BK);
        carol = vm.addr(CK);
        stranger = vm.addr(XK);
        aid.register(white, "alice");
        aid.register(black, "bob");
        aid.register(carol, "carol");
    }

    // ------------------------------------------------------------------ helpers

    function _mv(uint256 from, uint256 to) internal pure returns (uint16) {
        return uint16(from | (to << 6));
    }

    function _setup(uint32 base, uint32 inc, uint8 mode) internal returns (PitArena.Setup memory s) {
        s = PitArena.Setup({
            white: white,
            black: black,
            whiteSession: vm.addr(WS),
            blackSession: vm.addr(BS),
            baseSeconds: base,
            incrementSeconds: inc,
            mode: mode,
            rated: true,
            arenaId: 0,
            gambitId: 0,
            createdAt: uint64(block.timestamp),
            nonce: ++nonce
        });
    }

    function _sig(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev transcript with a simple clock: each side loses 1 s per move from base, plus increment
    function _transcript(uint16[] memory moves, uint32 base, uint32 inc) internal pure returns (bytes memory t) {
        uint256 cw = uint256(base) * 1000;
        uint256 cb = cw;
        for (uint256 i; i < moves.length; ++i) {
            uint256 c;
            if (i % 2 == 0) {
                cw = cw - 1000 + uint256(inc) * 1000;
                c = cw;
            } else {
                cb = cb - 1000 + uint256(inc) * 1000;
                c = cb;
            }
            t = abi.encodePacked(t, moves[i], uint32(c));
        }
    }

    function _scholar() internal pure returns (uint16[] memory m) {
        m = new uint16[](7);
        m[0] = _mv(12, 28); // e4
        m[1] = _mv(52, 36); // e5
        m[2] = _mv(5, 26); // Bc4
        m[3] = _mv(57, 42); // Nc6
        m[4] = _mv(3, 39); // Qh5
        m[5] = _mv(62, 45); // Nf6
        m[6] = _mv(39, 53); // Qxf7#
    }

    function _prefix(uint16[] memory m, uint256 n) internal pure returns (uint16[] memory p) {
        p = new uint16[](n);
        for (uint256 i; i < n; ++i) p[i] = m[i];
    }

    function _setupSigs(PitArena.Setup memory s) internal view returns (bytes memory sw, bytes memory sb) {
        bytes32 id = arena.gameIdOf(s);
        return (_sig(WK, id), _sig(BK, id));
    }

    /// @dev MoveHead signatures for the last two plies of a transcript.
    function _heads(PitArena.Setup memory s, bytes memory t) internal view returns (bytes memory last, bytes memory prev) {
        bytes32 id = arena.gameIdOf(s);
        uint16 n = uint16(t.length / 6);
        if (n == 0) return ("", "");
        bool lastWhite = n % 2 == 1;
        last = _sig(lastWhite ? WS : BS, arena.headDigest(id, n, arena.headOf(id, t, n)));
        if (n > 1) prev = _sig(lastWhite ? BS : WS, arena.headDigest(id, n - 1, arena.headOf(id, t, n - 1)));
    }

    function _resultSigs(PitArena.Setup memory s, bytes memory t, uint8 result, uint8 reason, bool w, bool b)
        internal
        view
        returns (bytes memory rw, bytes memory rb)
    {
        bytes32 id = arena.gameIdOf(s);
        uint16 n = uint16(t.length / 6);
        bytes32 d = arena.resultDigest(id, n, arena.headOf(id, t, n), result, reason);
        if (w) rw = _sig(WS, d);
        if (b) rb = _sig(BS, d);
    }

    function _state(PitArena.Setup memory s) internal view returns (PitArena.Game memory) {
        return arena.gameOf(arena.gameIdOf(s));
    }

    function _rating(address who, uint8 cat) internal view returns (uint16) {
        PitLeague.Standing[5] memory st = league.standingsOf(league.tokenOf(who));
        return st[cat].rating;
    }

    function _expectError(bytes memory err, bytes4 sel) internal pure {
        require(bytes4(err) == sel, "unexpected error");
    }

    // ------------------------------------------------------------------ path 1: agreed results

    function testScholarsMateSettledByAgreement() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        bytes memory t = _transcript(_scholar(), 180, 2);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory rw, bytes memory rb) = _resultSigs(s, t, 1, 1, true, true);
        arena.settle(s, sw, sb, t, 1, 1, rw, rb);

        PitArena.Game memory g = _state(s);
        require(g.state == 3 && g.result == 1 && g.reason == 1 && g.plies == 7, "settled");
        require(g.whiteId == uint256(keccak256("alice")) && g.blackId == uint256(keccak256("bob")), "agent ids");
        // 3+2 is blitz (180 + 80 = 260 s); equal ratings, K = 40 -> +20 / -20
        require(_rating(white, 1) == 1520 && _rating(black, 1) == 1480, "elo");
        require(g.whiteDelta == 20 && g.blackDelta == -20, "deltas");
        PitLeague.Profile memory pw = league.profileOf(g.whiteId);
        require(pw.games == 1 && pw.wins == 1, "profile");
        uint32 want = league.BADGE_FIRST_GAME() | league.BADGE_FIRST_WIN() | league.BADGE_CHECKMATE();
        require(pw.badges == want, "badges");
        require(keccak256(bytes(pw.handle)) == keccak256("alice"), "handle copied from Agent ID");
        require(arena.settledCount() == 1, "archive");
    }

    function testLoserAloneCanConcede() public {
        PitArena.Setup memory s = _setup(60, 0, 0);
        bytes memory t = _transcript(_prefix(_scholar(), 2), 60, 0);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (, bytes memory rb) = _resultSigs(s, t, 1, 2, false, true);
        arena.settle(s, sw, sb, t, 1, 2, "", rb);
        PitArena.Game memory g = _state(s);
        require(g.state == 3 && g.result == 1 && g.reason == 2, "resigned");
        require(_rating(white, 0) == 1520, "bullet rating");
    }

    function testWinnerAloneCannotSettle() public {
        PitArena.Setup memory s = _setup(60, 0, 0);
        bytes memory t = _transcript(_prefix(_scholar(), 2), 60, 0);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory rw,) = _resultSigs(s, t, 1, 2, true, false);
        try arena.settle(s, sw, sb, t, 1, 2, rw, "") {
            revert("winner settled alone");
        } catch (bytes memory err) {
            _expectError(err, PitArena.BadSignature.selector);
        }
    }

    function testForgedSetupSignatureRefused() public {
        PitArena.Setup memory s = _setup(60, 0, 0);
        bytes memory t = _transcript(_prefix(_scholar(), 2), 60, 0);
        bytes32 id = arena.gameIdOf(s);
        bytes memory sw = _sig(WK, id);
        bytes memory forged = _sig(CK, id); // carol signs in bob's name
        (bytes memory rw, bytes memory rb) = _resultSigs(s, t, 1, 2, true, true);
        try arena.settle(s, sw, forged, t, 1, 2, rw, rb) {
            revert("forged setup accepted");
        } catch (bytes memory err) {
            _expectError(err, PitArena.BadSignature.selector);
        }
    }

    function testPlayerWithoutAgentIdRefused() public {
        PitArena.Setup memory s = _setup(60, 0, 0);
        s.black = stranger;
        bytes memory t = _transcript(_prefix(_scholar(), 2), 60, 0);
        bytes32 id = arena.gameIdOf(s);
        bytes memory sw = _sig(WK, id);
        bytes memory sb = _sig(XK, id);
        (bytes memory rw, bytes memory rb) = _resultSigs(s, t, 1, 2, true, true);
        try arena.settle(s, sw, sb, t, 1, 2, rw, rb) {
            revert("non-holder played");
        } catch (bytes memory err) {
            _expectError(err, PitLeague.NoAgentId.selector);
        }
    }

    function testSettledGameCannotBeSettledAgain() public {
        PitArena.Setup memory s = _setup(60, 0, 0);
        bytes memory t = _transcript(_prefix(_scholar(), 2), 60, 0);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory rw, bytes memory rb) = _resultSigs(s, t, 3, 8, true, true);
        arena.settle(s, sw, sb, t, 3, 8, rw, rb);
        try arena.settle(s, sw, sb, t, 3, 8, rw, rb) {
            revert("double settle");
        } catch (bytes memory err) {
            _expectError(err, PitArena.WrongState.selector);
        }
    }

    function testExpiredSetupRefused() public {
        PitArena.Setup memory s = _setup(60, 0, 0);
        bytes memory t = _transcript(_prefix(_scholar(), 2), 60, 0);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory rw, bytes memory rb) = _resultSigs(s, t, 3, 8, true, true);
        vm.warp(block.timestamp + 8 days);
        try arena.settle(s, sw, sb, t, 3, 8, rw, rb) {
            revert("expired accepted");
        } catch (bytes memory err) {
            _expectError(err, PitArena.Expired.selector);
        }
    }

    // ------------------------------------------------------------------ path 2: replay on-chain

    function testAnchoredCheckmateFinalizesAfterContestWindow() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        bytes memory t = _transcript(_scholar(), 180, 2);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t);
        vm.prank(white);
        arena.anchor(s, sw, sb, t, last, prev, false);
        PitArena.Game memory g = _state(s);
        require(g.state == 2 && g.result == 1 && g.reason == 1, "pending mate");
        bytes32 id = arena.gameIdOf(s);
        try arena.finalize(id) {
            revert("finalized early");
        } catch (bytes memory err) {
            _expectError(err, PitArena.TooEarly.selector);
        }
        vm.warp(block.timestamp + 31 minutes);
        arena.finalize(id);
        g = _state(s);
        require(g.state == 3 && g.result == 1 && _rating(white, 1) == 1520, "final");
    }

    function testOnlyAPlayerMayAnchor() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        bytes memory t = _transcript(_scholar(), 180, 2);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t);
        vm.prank(carol);
        try arena.anchor(s, sw, sb, t, last, prev, false) {
            revert("outsider anchored");
        } catch (bytes memory err) {
            _expectError(err, PitArena.NotAPlayer.selector);
        }
    }

    function testStallingPlayerLosesOnChainClock() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        bytes memory t = _transcript(_prefix(_scholar(), 3), 180, 2); // black to move, black stalls
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t);
        vm.prank(white);
        arena.anchor(s, sw, sb, t, last, prev, false);
        PitArena.Game memory g = _state(s);
        require(g.state == 1, "anchored");
        // black's clock after ply 2: 180000 - 1000 + 2000 = 181000 ms
        require(g.clockBlack == 181000, "black clock");
        bytes32 id = arena.gameIdOf(s);
        vm.warp(block.timestamp + 181);
        try arena.claimTimeout(id) {
            revert("timeout before flag");
        } catch (bytes memory err) {
            _expectError(err, PitArena.NotFlagged.selector);
        }
        vm.warp(block.timestamp + 1);
        arena.claimTimeout(id);
        g = _state(s);
        require(g.state == 2 && g.result == 1 && g.reason == 3, "pending timeout");
        vm.warp(block.timestamp + 31 minutes);
        arena.finalize(id);
        require(_state(s).state == 3, "settled on time");
    }

    function testGameContinuesOnChainToMate() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        uint16[] memory sm = _scholar();
        bytes memory t = _transcript(_prefix(sm, 4), 180, 2); // white to move
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t);
        vm.prank(black);
        arena.anchor(s, sw, sb, t, last, prev, false); // black anchors, white plays on
        bytes32 id = arena.gameIdOf(s);

        vm.warp(block.timestamp + 5);
        vm.prank(white);
        arena.move(id, sm[4], ""); // Qh5, from the wallet: accepts the anchored history
        require(_state(s).accepted, "white accepted");
        vm.warp(block.timestamp + 3);
        vm.prank(vm.addr(BS));
        arena.move(id, sm[5], ""); // Nf6, from black's session key
        try arena.move(id, sm[6], "") {
            revert("outsider moved");
        } catch (bytes memory err) {
            _expectError(err, PitArena.NotYourTurn.selector);
        }
        vm.prank(white);
        arena.move(id, sm[6], ""); // Qxf7#
        PitArena.Game memory g = _state(s);
        require(g.state == 3 && g.result == 1 && g.reason == 1 && g.plies == 7, "mated on-chain");
        // the on-chain head continues the off-chain hash chain. Both clocks were 182000 ms at
        // anchoring (180 s base, four plies of -1 s +2 s each side).
        bytes32 h = arena.headOf(id, t, 4);
        h = keccak256(abi.encodePacked(h, sm[4], uint32(182000 - 5000 + 2000))); // white used 5 s
        h = keccak256(abi.encodePacked(h, sm[5], uint32(182000 - 3000 + 2000))); // black used 3 s
        h = keccak256(abi.encodePacked(h, sm[6], uint32(179000 + 2000))); // white moved at once
        require(g.head == h, "head chain");
        require(g.clockWhite == 181000 && g.clockBlack == 181000, "clocks");
    }

    function testIllegalOnChainMoveRefused() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        bytes memory t = _transcript(_prefix(_scholar(), 2), 180, 2);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t);
        vm.prank(white);
        arena.anchor(s, sw, sb, t, last, prev, false);
        bytes32 id = arena.gameIdOf(s);
        vm.prank(white);
        try arena.move(id, _mv(3, 59), "") {
            revert("queen jumped");
        } catch (bytes memory err) {
            _expectError(err, ChessEngine.IllegalMove.selector);
        }
    }

    function testInflatedClockRefused() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        bytes memory t = abi.encodePacked(_mv(12, 28), uint32(183000)); // 180 s + 2 s max, claims 183 s
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last,) = _heads(s, t);
        vm.prank(white);
        try arena.anchor(s, sw, sb, t, last, "", false) {
            revert("clock inflation accepted");
        } catch (bytes memory err) {
            _expectError(err, PitArena.ClockViolation.selector);
        }
    }

    function testThreefoldRepetitionClaim() public {
        PitArena.Setup memory s = _setup(300, 0, 0);
        uint16[] memory m = new uint16[](8);
        for (uint256 i; i < 2; ++i) {
            m[i * 4] = _mv(6, 21);
            m[i * 4 + 1] = _mv(62, 45);
            m[i * 4 + 2] = _mv(21, 6);
            m[i * 4 + 3] = _mv(45, 62);
        }
        bytes memory t = _transcript(m, 300, 0);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t);
        vm.prank(black);
        arena.anchor(s, sw, sb, t, last, prev, true);
        PitArena.Game memory g = _state(s);
        require(g.state == 2 && g.result == 3 && g.reason == 7, "threefold");
    }

    function testDrawClaimWithoutGroundsReverts() public {
        PitArena.Setup memory s = _setup(300, 0, 0);
        bytes memory t = _transcript(_prefix(_scholar(), 2), 300, 0);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t);
        vm.prank(black);
        try arena.anchor(s, sw, sb, t, last, prev, true) {
            revert("baseless draw claim");
        } catch (bytes memory err) {
            _expectError(err, PitArena.NothingToClaim.selector);
        }
    }

    // ------------------------------------------------------------------ path 3: contest

    function testStaleAnchorForfeits() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        uint16[] memory sm = _scholar();
        bytes memory t5 = _transcript(_prefix(sm, 5), 180, 2); // the real game went on to ply 5
        bytes memory t3 = _transcript(_prefix(sm, 3), 180, 2); // white anchors an older position
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t3);
        vm.prank(white);
        arena.anchor(s, sw, sb, t3, last, prev, false);
        bytes32 id = arena.gameIdOf(s);
        // black holds white's signed head for ply 5
        bytes32 h5 = arena.headOf(id, t5, 5);
        bytes memory proof = _sig(WS, arena.headDigest(id, 5, h5));
        vm.prank(black);
        arena.contest(id, t3, 5, h5, proof);
        PitArena.Game memory g = _state(s);
        require(g.state == 3 && g.result == 2 && g.reason == 12, "white forfeits");
    }

    function testRewrittenMoveForfeits() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        uint16[] memory sm = _scholar();
        bytes memory real = _transcript(_prefix(sm, 3), 180, 2); // white played Bc4 at ply 3
        uint16[] memory alt = _prefix(sm, 3);
        alt[2] = _mv(6, 21); // later white claims ply 3 was Nf3
        bytes memory fake = _transcript(alt, 180, 2);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, fake);
        vm.prank(white);
        arena.anchor(s, sw, sb, fake, last, prev, false);
        bytes32 id = arena.gameIdOf(s);
        bytes32 hReal = arena.headOf(id, real, 3);
        bytes memory proof = _sig(WS, arena.headDigest(id, 3, hReal));
        arena.contest(id, fake, 3, hReal, proof); // anyone can submit the proof
        require(_state(s).result == 2 && _state(s).reason == 12, "equivocation punished");
    }

    function testHonestAnchorCannotBeContested() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        bytes memory t = _transcript(_prefix(_scholar(), 3), 180, 2);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t);
        vm.prank(white);
        arena.anchor(s, sw, sb, t, last, prev, false);
        bytes32 id = arena.gameIdOf(s);
        bytes32 h3 = arena.headOf(id, t, 3);
        try arena.contest(id, t, 3, h3, last) {
            revert("no conflict accepted");
        } catch (bytes memory err) {
            _expectError(err, PitArena.NoConflict.selector);
        }
        // black's own later head is not a proof against white
        try arena.contest(id, t, 4, h3, _sig(BS, arena.headDigest(id, 4, h3))) {
            revert("wrong signer accepted");
        } catch (bytes memory err) {
            _expectError(err, PitArena.BadSignature.selector);
        }
    }

    function testContestClosesOnceOpponentPlaysOnChain() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        uint16[] memory sm = _scholar();
        bytes memory t5 = _transcript(_prefix(sm, 5), 180, 2);
        bytes memory t3 = _transcript(_prefix(sm, 3), 180, 2);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t3);
        vm.prank(white);
        arena.anchor(s, sw, sb, t3, last, prev, false);
        bytes32 id = arena.gameIdOf(s);
        vm.prank(black);
        arena.move(id, sm[3], ""); // black plays on instead of contesting
        bytes32 h5 = arena.headOf(id, t5, 5);
        try arena.contest(id, t3, 5, h5, _sig(WS, arena.headDigest(id, 5, h5))) {
            revert("contest after acceptance");
        } catch (bytes memory err) {
            _expectError(err, PitArena.ContestClosed.selector);
        }
    }

    // ------------------------------------------------------------------ daily and abort

    function testDailyGamePerMoveDeadline() public {
        PitArena.Setup memory s = _setup(1 days, 0, 1);
        bytes memory t = _transcript(_prefix(_scholar(), 2), 1 days, 0);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t);
        vm.prank(black);
        arena.anchor(s, sw, sb, t, last, prev, false);
        bytes32 id = arena.gameIdOf(s);
        vm.warp(block.timestamp + 23 hours);
        vm.prank(white);
        arena.move(id, _mv(5, 26), ""); // on time
        vm.warp(block.timestamp + 1 days + 1);
        arena.claimTimeout(id); // black let a day pass; black is the anchorer, so final at once
        PitArena.Game memory g = _state(s);
        require(g.state == 3 && g.result == 1 && g.reason == 3, "daily timeout");
        require(_rating(white, 4) == 1520, "daily rating");
    }

    function testNoFirstMoveAborts() public {
        PitArena.Setup memory s = _setup(60, 0, 0);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        vm.prank(black);
        arena.anchor(s, sw, sb, "", "", "", false);
        bytes32 id = arena.gameIdOf(s);
        vm.warp(block.timestamp + 61);
        arena.claimTimeout(id);
        vm.warp(block.timestamp + 31 minutes);
        arena.finalize(id);
        PitArena.Game memory g = _state(s);
        require(g.state == 3 && g.result == 4 && g.reason == 13, "aborted");
        require(_rating(white, 0) == 0 && league.profileOf(g.whiteId).games == 0, "aborted games are not rated");
    }

    function testResignOnChainSettlesAtOnce() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        bytes memory t = _transcript(_prefix(_scholar(), 3), 180, 2);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t);
        vm.prank(white);
        arena.anchor(s, sw, sb, t, last, prev, false);
        bytes32 id = arena.gameIdOf(s); // compute first: prank applies to the next external call
        vm.prank(black);
        arena.resign(id);
        require(_state(s).state == 3 && _state(s).result == 1 && _state(s).reason == 2, "resigned");
    }

    // ------------------------------------------------------------------ gambits

    function _kingsGambit() internal pure returns (bytes memory) {
        return abi.encodePacked(_mv(12, 28), _mv(52, 36), _mv(13, 29), _mv(36, 29)); // e4 e5 f4 exf4
    }

    function testGambitVerifiedAndThematicGameCounted() public {
        vm.prank(carol);
        uint32 gid = book.propose("King's Gambit Accepted", _kingsGambit());
        GambitBook.Gambit memory gb = book.gambitOf(gid);
        require(gb.side == 0 && gb.deficit == 1 && gb.plies == 4, "white is down a pawn");
        require(gb.author == uint256(keccak256("carol")), "author is the Agent ID");

        PitArena.Setup memory s = _setup(300, 3, 0);
        s.gambitId = gid;
        uint16[] memory m = new uint16[](6);
        m[0] = _mv(12, 28);
        m[1] = _mv(52, 36);
        m[2] = _mv(13, 29);
        m[3] = _mv(36, 29);
        m[4] = _mv(6, 21); // Nf3
        m[5] = _mv(54, 46); // g6
        bytes memory t = _transcript(m, 300, 3);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory rw, bytes memory rb) = _resultSigs(s, t, 1, 2, true, true);
        arena.settle(s, sw, sb, t, 1, 2, rw, rb);
        gb = book.gambitOf(gid);
        require(gb.games == 1 && gb.gambiteerWins == 1 && gb.players == 2, "gambit stats");
        require(book.authorScore(uint256(keccak256("carol"))) == 2, "author score");
        uint32 badges = league.profileOf(league.tokenOf(white)).badges;
        require(badges & league.BADGE_GAMBITEER() != 0, "gambiteer badge");
    }

    function testThematicGameMustFollowTheLine() public {
        vm.prank(carol);
        uint32 gid = book.propose("King's Gambit Accepted", _kingsGambit());
        PitArena.Setup memory s = _setup(300, 3, 0);
        s.gambitId = gid;
        bytes memory t = _transcript(_prefix(_scholar(), 4), 300, 3); // Bc4 instead of f4
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory rw, bytes memory rb) = _resultSigs(s, t, 3, 8, true, true);
        try arena.settle(s, sw, sb, t, 3, 8, rw, rb) {
            revert("off-book game accepted");
        } catch (bytes memory err) {
            _expectError(err, PitArena.GambitMismatch.selector);
        }
    }

    function testGambitBookRefusals() public {
        vm.startPrank(carol);
        try book.propose("Quiet line", abi.encodePacked(_mv(12, 28), _mv(52, 36), _mv(6, 21))) {
            revert("no sacrifice accepted");
        } catch (bytes memory err) {
            _expectError(err, GambitBook.NotAGambit.selector);
        }
        try book.propose("Teleport", abi.encodePacked(_mv(12, 36), _mv(52, 44), _mv(6, 21))) {
            revert("illegal line accepted");
        } catch (bytes memory err) {
            _expectError(err, ChessEngine.IllegalMove.selector);
        }
        book.propose("King's Gambit Accepted", _kingsGambit());
        try book.propose("Copy", _kingsGambit()) {
            revert("duplicate accepted");
        } catch (bytes memory err) {
            _expectError(err, GambitBook.Duplicate.selector);
        }
        vm.stopPrank();
        vm.prank(stranger);
        try book.propose("No identity", _kingsGambit()) {
            revert("non-holder published");
        } catch (bytes memory err) {
            _expectError(err, PitLeague.NoAgentId.selector);
        }
    }

    // ------------------------------------------------------------------ arenas and ratings

    function testArenaScoringStreakAndPairCap() public {
        vm.prank(carol);
        uint64 aidArena = league.createArena("Friday Blitz", uint64(block.timestamp), uint64(block.timestamp + 1 hours), 180, 2, 0);
        vm.prank(white);
        league.joinArena(aidArena);
        vm.prank(black);
        league.joinArena(aidArena);
        uint32[4] memory expectWhite = [uint32(2), 4, 8, 8]; // 2, 2, then 4 on fire, then the pair cap
        for (uint256 i; i < 4; ++i) {
            PitArena.Setup memory s = _setup(180, 2, 0);
            s.arenaId = aidArena;
            bytes memory t = _transcript(_prefix(_scholar(), 2), 180, 2);
            (bytes memory sw, bytes memory sb) = _setupSigs(s);
            (, bytes memory rb) = _resultSigs(s, t, 1, 2, false, true);
            arena.settle(s, sw, sb, t, 1, 2, "", rb);
            (, uint32 pts,,) = league.entries(aidArena, league.tokenOf(white));
            require(pts == expectWhite[i], "arena points");
        }
    }

    function testEloTable() public view {
        require(league.expectedScore(1500, 1500) == 5000, "even");
        require(league.expectedScore(1900, 1500) == 9091, "400 up");
        require(league.expectedScore(2500, 1500) == 9091, "capped at 400");
        require(league.expectedScore(1500, 1900) == 909, "400 down");
        require(league.expectedScore(1612, 1600) == 5172, "interpolated"); // 5000 + 359 * 12 / 25
        require(league.eloDelta(1500, 1500, 10000, 40) == 20, "win");
        require(league.eloDelta(1500, 1900, 10000, 20) == 18, "upset");
        require(league.eloDelta(1900, 1500, 5000, 20) == -8, "draw vs weaker");
    }

    function testTimeCategories() public view {
        require(league.categoryOf(0, 60, 0) == 0 && league.categoryOf(0, 120, 1) == 0, "bullet");
        require(league.categoryOf(0, 180, 0) == 1 && league.categoryOf(0, 300, 3) == 1, "blitz");
        require(league.categoryOf(0, 600, 0) == 2 && league.categoryOf(0, 900, 10) == 2, "rapid");
        require(league.categoryOf(0, 1800, 0) == 3 && league.categoryOf(0, 1800, 20) == 3, "classical");
        require(league.categoryOf(1, 86400, 0) == 4, "daily");
    }

    function testAgentCard() public {
        vm.prank(white);
        league.register();
        vm.prank(white);
        league.setCard("style=sharp engine=asura-ab depth=4");
        require(
            keccak256(bytes(league.profileOf(league.tokenOf(white)).card))
                == keccak256("style=sharp engine=asura-ab depth=4"),
            "card"
        );
        vm.prank(white);
        try league.setCard("bad\nline") {
            revert("control chars accepted");
        } catch (bytes memory err) {
            _expectError(err, PitLeague.BadCard.selector);
        }
    }

    // ------------------------------------------------------------------ disputes and farming (review fixes)

    function _moveSig(uint256 key, bytes32 id, uint16 ply, uint16 mv) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(abi.encode(arena.MOVE_TYPEHASH(), id, ply, mv));
        return _sig(key, keccak256(abi.encodePacked("\x19\x01", arena.DOMAIN_SEPARATOR(), structHash)));
    }

    /// Black anchors right after its own move, with white at 57 s. White's on-chain clock starts at
    /// the grace instead, and white's session key answers through a relay: no gas, no wallet.
    function testAnchorAfterOwnMoveCannotWinOnTime() public {
        PitArena.Setup memory s = _setup(60, 0, 0);
        bytes32 id = arena.gameIdOf(s);
        uint16[] memory sm = _scholar();
        bytes memory t6 = _transcript(_prefix(sm, 6), 60, 0); // white to move, 57 s signed, Qxf7# on
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t6);
        vm.prank(black);
        arena.anchor(s, sw, sb, t6, last, prev, false);
        PitArena.Game memory g = _state(s);
        require(g.clockWhite == arena.ANCHOR_GRACE_MS(), "white gets the grace");
        require(g.clockBlack == 57000, "the anchorer keeps its own clock");

        vm.warp(block.timestamp + 58); // past white's signed 57 s, inside the grace
        try arena.claimTimeout(id) {
            revert("flagged inside the grace");
        } catch (bytes memory err) {
            _expectError(err, PitArena.NotFlagged.selector);
        }
        vm.prank(stranger); // the relay pays the gas
        arena.move(id, sm[6], _moveSig(WS, id, 7, sm[6]));
        g = _state(s);
        require(g.state == 3 && g.result == 1 && g.reason == 1 && g.plies == 7, "white mates and it is final");
    }

    /// The grace covers only a player who did not choose to go on-chain.
    function testAnchoringOnYourOwnTurnBuysNoTime() public {
        PitArena.Setup memory s = _setup(60, 0, 0);
        bytes memory t5 = _transcript(_prefix(_scholar(), 5), 60, 0); // black to move, 58 s signed
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t5);
        vm.prank(black);
        arena.anchor(s, sw, sb, t5, last, prev, false);
        PitArena.Game memory g = _state(s);
        require(g.clockBlack == 58000 && g.clockWhite == 57000, "no grace for the anchorer");
    }

    function testRelayedMoveNeedsTheMoversSignature() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        bytes32 id = arena.gameIdOf(s);
        uint16[] memory sm = _scholar();
        bytes memory t4 = _transcript(_prefix(sm, 4), 180, 2); // white to move
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory last, bytes memory prev) = _heads(s, t4);
        vm.prank(black);
        arena.anchor(s, sw, sb, t4, last, prev, false);
        try arena.move(id, sm[4], _moveSig(BS, id, 5, sm[4])) {
            revert("black moved for white");
        } catch (bytes memory err) {
            _expectError(err, PitArena.BadSignature.selector);
        }
        try arena.move(id, sm[4], _moveSig(WS, id, 6, sm[4])) {
            revert("signature for another ply");
        } catch (bytes memory err) {
            _expectError(err, PitArena.BadSignature.selector);
        }
        bytes32 h5 = keccak256(abi.encodePacked(arena.headOf(id, t4, 4), sm[4], uint32(184000)));
        try arena.move(id, sm[4], _sig(WS, arena.headDigest(id, 5, h5))) {
            revert("off-chain head signature used as a move");
        } catch (bytes memory err) {
            _expectError(err, PitArena.BadSignature.selector);
        }
        bytes memory ok = _moveSig(WS, id, 5, sm[4]);
        arena.move(id, sm[4], ok);
        require(_state(s).plies == 5 && _state(s).accepted, "white played on through a relay");
        try arena.move(id, sm[4], ok) {
            revert("move replayed");
        } catch (bytes memory err) {
            _expectError(err, PitArena.BadSignature.selector);
        }
    }

    /// White signed a draw at ply 4, then anchored and mated on-chain. Black's late
    /// countersignature is refused, and a result over the on-chain position still ends the game.
    function testStaleResultCannotOverturnOnChainPlay() public {
        PitArena.Setup memory s = _setup(180, 2, 0);
        bytes32 id = arena.gameIdOf(s);
        uint16[] memory m = new uint16[](5);
        m[0] = _mv(12, 28); // e4
        m[1] = _mv(53, 45); // f6
        m[2] = _mv(11, 27); // d4
        m[3] = _mv(54, 38); // g5
        m[4] = _mv(3, 39); // Qh5#
        bytes memory t4 = _transcript(_prefix(m, 4), 180, 2);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (bytes memory drawW,) = _resultSigs(s, t4, 3, 8, true, false);
        (bytes memory last, bytes memory prev) = _heads(s, t4);
        vm.prank(white);
        arena.anchor(s, sw, sb, t4, last, prev, false);
        vm.prank(white);
        arena.move(id, m[4], "");
        PitArena.Game memory g = _state(s);
        require(g.state == 2 && g.result == 1 && g.reason == 1, "white's checkmate is pending");

        (, bytes memory drawB) = _resultSigs(s, t4, 3, 8, false, true);
        try arena.settle(s, sw, sb, t4, 3, 8, drawW, drawB) {
            revert("stale draw accepted");
        } catch (bytes memory err) {
            _expectError(err, PitArena.BadTranscript.selector);
        }
        bytes memory t5 = abi.encodePacked(t4, m[4], g.clockWhite);
        require(arena.headOf(id, t5, 5) == g.head, "the on-chain ply continues the transcript");
        (, bytes memory concede) = _resultSigs(s, t5, 1, 1, false, true);
        arena.settle(s, sw, sb, t5, 1, 1, "", concede);
        g = _state(s);
        require(g.state == 3 && g.result == 1 && g.reason == 1 && g.plies == 5, "conceded over the chain's position");
    }

    /// Daily game, 7 days per move: black anchors ply 2 after signing ply 4. The contest stays open
    /// for 2 days plus the move time, then closes.
    function testDailyContestWindowCoversTheMoveTime() public {
        uint16[] memory sm = _scholar();
        for (uint256 late; late < 2; ++late) {
            PitArena.Setup memory s = _setup(7 days, 0, 1);
            bytes32 id = arena.gameIdOf(s);
            bytes memory t4 = _transcript(_prefix(sm, 4), 7 days, 0);
            bytes memory t2 = _transcript(_prefix(sm, 2), 7 days, 0);
            (bytes memory sw, bytes memory sb) = _setupSigs(s);
            (bytes memory last, bytes memory prev) = _heads(s, t2);
            vm.prank(black);
            arena.anchor(s, sw, sb, t2, last, prev, false);
            bytes32 h4 = arena.headOf(id, t4, 4);
            bytes memory proof = _sig(BS, arena.headDigest(id, 4, h4));
            uint256 t0 = block.timestamp;
            if (late == 0) {
                vm.warp(t0 + 6 days); // the old 2-day window would be long closed
                arena.contest(id, t2, 4, h4, proof);
                PitArena.Game memory g = _state(s);
                require(g.state == 3 && g.result == 1 && g.reason == 12, "black forfeits");
            } else {
                vm.warp(t0 + 9 days + 1);
                try arena.contest(id, t2, 4, h4, proof) {
                    revert("contest after the window");
                } catch (bytes memory err) {
                    _expectError(err, PitArena.ContestClosed.selector);
                }
            }
            vm.warp(t0);
        }
    }

    /// Rated games are replayed at settlement: an illegal transcript or a board result the board
    /// does not show is refused. Unrated games settle but leave no record.
    function testRatedSettleReplaysTheGame() public {
        bytes memory junk = new bytes(12); // a1a1 twice
        PitArena.Setup memory s = _setup(60, 0, 0);
        (bytes memory sw, bytes memory sb) = _setupSigs(s);
        (, bytes memory rb) = _resultSigs(s, junk, 1, 1, false, true);
        try arena.settle(s, sw, sb, junk, 1, 1, "", rb) {
            revert("illegal game rated");
        } catch (bytes memory err) {
            _expectError(err, ChessEngine.IllegalMove.selector);
        }
        bytes memory t2 = _transcript(_prefix(_scholar(), 2), 60, 0); // e4 e5
        (, rb) = _resultSigs(s, t2, 1, 1, false, true);
        try arena.settle(s, sw, sb, t2, 1, 1, "", rb) {
            revert("checkmate the board does not show");
        } catch (bytes memory err) {
            _expectError(err, PitArena.BadResult.selector);
        }
        (, rb) = _resultSigs(s, t2, 1, 2, false, true); // a resignation is not for the board to decide
        arena.settle(s, sw, sb, t2, 1, 2, "", rb);
        require(_rating(white, 0) == 1520, "rated resignation");

        PitArena.Setup memory u = _setup(60, 0, 0);
        u.rated = false;
        (sw, sb) = _setupSigs(u);
        bytes memory t150 = new bytes(900);
        (, rb) = _resultSigs(u, t150, 1, 1, false, true);
        arena.settle(u, sw, sb, t150, 1, 1, "", rb);
        require(_state(u).state == 3, "unrated game settled");
        PitLeague.Profile memory p = league.profileOf(league.tokenOf(white));
        require(p.games == 1 && p.wins == 1 && p.streak == 1, "only the rated game counts");
        require(p.badges & (league.BADGE_MARATHON() | league.BADGE_CHECKMATE()) == 0, "no badges from unrated games");
        require(league.standingsOf(league.tokenOf(white))[0].games == 1, "standings count rated games only");
    }

    /// Ratings move for at most three games per pair per UTC day.
    function testPairCapLimitsRatingFarming() public {
        bytes memory t2 = _transcript(_prefix(_scholar(), 2), 60, 0);
        for (uint256 i; i < 5; ++i) {
            PitArena.Setup memory s = _setup(60, 0, 0);
            (bytes memory sw, bytes memory sb) = _setupSigs(s);
            (, bytes memory rb) = _resultSigs(s, t2, 1, 2, false, true);
            arena.settle(s, sw, sb, t2, 1, 2, "", rb);
            PitArena.Game memory g = _state(s);
            require(i < 3 ? g.whiteDelta > 0 : g.whiteDelta == 0, "deltas");
        }
        require(league.profileOf(league.tokenOf(white)).games == 3, "three games count today");
        uint16 r = _rating(white, 0);
        require(r > 1500 && r < 1560, "three wins of rating");
        vm.warp(block.timestamp + 1 days);
        PitArena.Setup memory s2 = _setup(60, 0, 0);
        (bytes memory sw2, bytes memory sb2) = _setupSigs(s2);
        (, bytes memory rb2) = _resultSigs(s2, t2, 1, 2, false, true);
        arena.settle(s2, sw2, sb2, t2, 1, 2, "", rb2);
        require(league.profileOf(league.tokenOf(white)).games == 4 && _rating(white, 0) > r, "a new day counts again");
    }
}
