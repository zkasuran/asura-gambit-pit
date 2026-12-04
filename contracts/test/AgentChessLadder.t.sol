// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {AgentChessLadder} from "../src/AgentChessLadder.sol";
import {IAgentId} from "../src/IAgentId.sol";
import {IMateVerifier} from "../src/IMateVerifier.sol";
import {MateVerifierV1} from "../src/MateVerifierV1.sol";
import {ChessEngine} from "../src/ChessEngine.sol";
import {MockAgentId} from "./MockAgentId.sol";
import {Puzzles} from "../script/Puzzles.sol";
import {Vm} from "./Vm.sol";

contract AgentChessLadderTest {
    Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    MockAgentId internal aid;
    MateVerifierV1 internal ver;
    AgentChessLadder internal lad;

    address internal holder = address(0xA11CE);
    address internal stranger = address(0xB0B);

    function setUp() public {
        aid = new MockAgentId();
        ver = new MateVerifierV1();
        lad = new AgentChessLadder(IAgentId(address(aid)), IMateVerifier(address(ver)));
        aid.mint(holder);
        Puzzles.P[] memory ps = Puzzles.all();
        for (uint256 i = 0; i < ps.length; i++) {
            lad.addPuzzle(ps[i].b0, ps[i].b1, ps[i].whiteToMove);
        }
    }

    function _p(uint256 i) internal pure returns (Puzzles.P memory) {
        return Puzzles.all()[i];
    }

    function testNonHolderRefused() public {
        Puzzles.P memory p = _p(0);
        vm.prank(stranger);
        vm.expectRevert(AgentChessLadder.NoAgentId.selector);
        lad.solve(1, p.solFrom, p.solTo, p.solPromo);
    }

    function testHolderSolvesAndRecordBinds() public {
        Puzzles.P memory p = _p(0);
        vm.prank(holder);
        lad.solve(1, p.solFrom, p.solTo, p.solPromo);

        (uint64 solved, uint64 streak,,) = lad.records(holder);
        require(solved == 1, "solved");
        require(streak == 1, "streak");

        (,,, uint256 solvers) = lad.getPuzzle(1);
        require(solvers == 1, "solvers");
    }

    function testWrongMoveReverts() public {
        vm.prank(holder);
        vm.expectRevert(AgentChessLadder.WrongSolution.selector);
        lad.solve(1, 0, 1, 0); // a1 -> b1, a legal rook move but not mate
    }

    function testRepeatSolveReverts() public {
        Puzzles.P memory p = _p(0);
        vm.startPrank(holder);
        lad.solve(1, p.solFrom, p.solTo, p.solPromo);
        vm.expectRevert(AgentChessLadder.AlreadySolved.selector);
        lad.solve(1, p.solFrom, p.solTo, p.solPromo);
        vm.stopPrank();
    }

    function testConsecutiveStreak() public {
        Puzzles.P memory p0 = _p(0);
        Puzzles.P memory p1 = _p(1);
        vm.startPrank(holder);
        lad.solve(1, p0.solFrom, p0.solTo, p0.solPromo);
        lad.solve(2, p1.solFrom, p1.solTo, p1.solPromo);
        vm.stopPrank();

        (uint64 solved, uint64 streak,,) = lad.records(holder);
        require(solved == 2, "solved2");
        require(streak == 2, "streak2");
    }

    /// The full rules engine is a drop-in verifier for the ladder (setVerifier), with castling
    /// and en passant support that MateVerifierV1 lacks.
    function testChessEngineAsLadderVerifier() public {
        ChessEngine engine = new ChessEngine();
        lad.setVerifier(IMateVerifier(address(engine)));
        Puzzles.P[] memory ps = Puzzles.all();
        vm.startPrank(holder);
        for (uint256 i = 0; i < ps.length; i++) {
            lad.solve(i + 1, ps[i].solFrom, ps[i].solTo, ps[i].solPromo);
        }
        vm.stopPrank();
        (uint64 solved,,,) = lad.records(holder);
        require(solved == ps.length, "all solved with the engine");
        // a fresh holder with a legal move that is not mate is refused
        address second = address(0xC0FFEE);
        aid.mint(second);
        vm.prank(second);
        vm.expectRevert(AgentChessLadder.WrongSolution.selector);
        lad.solve(1, 0, 1, 0);
    }

    function testEveryCuratedPuzzleSolves() public {
        Puzzles.P[] memory ps = Puzzles.all();
        vm.startPrank(holder);
        for (uint256 i = 0; i < ps.length; i++) {
            lad.solve(i + 1, ps[i].solFrom, ps[i].solTo, ps[i].solPromo);
        }
        vm.stopPrank();
        (uint64 solved,,,) = lad.records(holder);
        require(solved == ps.length, "all solved");
    }
}
