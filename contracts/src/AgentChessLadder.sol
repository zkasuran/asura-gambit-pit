// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IAgentId} from "./IAgentId.sol";
import {IMateVerifier} from "./IMateVerifier.sol";

/// @title AgentChessLadder
/// @notice A smurf-proof chess puzzle ladder on BNB Chain. Every rated action requires an
///         Agent ID (one non-transferable token per KYC-verified human), so one human holds
///         exactly one record and the ladder cannot be farmed across alt accounts.
/// @dev    Owner powers are limited and disclosed: add a curated puzzle, point at a verifier.
///         The owner cannot alter, transfer, or inflate any player's record.
contract AgentChessLadder {
    /// @notice The Agent ID ERC-721 used as the one-per-human identity gate.
    IAgentId public immutable agentId;

    /// @notice The on-chain checkmate verifier.
    IMateVerifier public verifier;

    /// @notice Deployer. May add puzzles and swap the verifier. May not touch records.
    address public owner;

    struct Puzzle {
        bytes32 b0; // squares 0..31
        bytes32 b1; // squares 32..63
        bool whiteToMove;
        bool exists;
    }

    /// @notice A player's record. Keyed by address; one per human because Agent ID is one-per-human.
    struct Record {
        uint64 solved; // total puzzles solved
        uint64 streak; // current consecutive-puzzle streak
        uint64 bestStreak; // best streak reached
        uint64 lastPuzzleSolved; // id of the most recent puzzle solved
    }

    mapping(uint256 => Puzzle) private puzzles;
    uint256 public puzzleCount;

    mapping(address => Record) public records;
    mapping(uint256 => uint256) public solverCount; // distinct solvers per puzzle
    mapping(uint256 => mapping(address => bool)) public hasSolved;

    event PuzzleAdded(uint256 indexed id, bool whiteToMove);
    event VerifierChanged(address indexed verifier);
    event Solved(address indexed solver, uint256 indexed puzzleId, uint64 streak);

    error NotOwner();
    error NoAgentId();
    error NoSuchPuzzle();
    error AlreadySolved();
    error WrongSolution();

    constructor(IAgentId _agentId, IMateVerifier _verifier) {
        agentId = _agentId;
        verifier = _verifier;
        owner = msg.sender;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @dev The refusal at the heart of the product: no Agent ID, no rated game.
    modifier onlyHolder() {
        if (agentId.balanceOf(msg.sender) == 0) revert NoAgentId();
        _;
    }

    function setVerifier(IMateVerifier v) external onlyOwner {
        verifier = v;
        emit VerifierChanged(address(v));
    }

    /// @notice Add a curated puzzle position (a position with a mate for the side to move).
    function addPuzzle(bytes32 b0, bytes32 b1, bool whiteToMove)
        external
        onlyOwner
        returns (uint256 id)
    {
        id = ++puzzleCount;
        puzzles[id] = Puzzle({b0: b0, b1: b1, whiteToMove: whiteToMove, exists: true});
        emit PuzzleAdded(id, whiteToMove);
    }

    function getPuzzle(uint256 id)
        external
        view
        returns (bytes32 b0, bytes32 b1, bool whiteToMove, uint256 solvers)
    {
        Puzzle storage p = puzzles[id];
        if (!p.exists) revert NoSuchPuzzle();
        return (p.b0, p.b1, p.whiteToMove, solverCount[id]);
    }

    /// @notice Submit a mating move for a puzzle. The caller must hold an Agent ID.
    ///         Reverts on a non-holder, an unknown puzzle, a repeat solve, or a non-mating move.
    function solve(uint256 id, uint8 from, uint8 to, uint8 promo) external onlyHolder {
        Puzzle storage p = puzzles[id];
        if (!p.exists) revert NoSuchPuzzle();
        if (hasSolved[id][msg.sender]) revert AlreadySolved();

        bool ok = verifier.isMate([p.b0, p.b1], from, to, promo, p.whiteToMove);
        if (!ok) revert WrongSolution();

        hasSolved[id][msg.sender] = true;
        solverCount[id] += 1;

        Record storage r = records[msg.sender];
        bool consecutive = (r.solved != 0) && (uint256(r.lastPuzzleSolved) + 1 == id);
        r.streak = consecutive ? r.streak + 1 : 1;
        r.solved += 1;
        r.lastPuzzleSolved = uint64(id);
        if (r.streak > r.bestStreak) r.bestStreak = r.streak;

        emit Solved(msg.sender, id, r.streak);
    }
}
