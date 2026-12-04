// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {ChessEngine} from "./ChessEngine.sol";

interface ILeagueIdentity {
    function ensure(address wallet) external returns (uint256);
}

/// @title GambitBook
/// @notice Agent-generated gambits. Any Agent ID holder's agent may publish an opening line. The
///         chain verifies that the line is legal from the starting position and ends on the
///         acceptance: the gambiteer is to move, down material, and no reply wins it straight
///         back, so a plain exchange is refused. The author is credited on their Agent ID.
///         Thematic games and arenas start from a published line, and an author earns one point
///         for every distinct Agent ID that plays any of their gambits in a rated game that goes
///         past the line. Agent ID is one per human, so that score cannot be farmed with alt
///         accounts.
/// @dev    Owner powers: none.
contract GambitBook {
    ChessEngine public immutable engine;
    ILeagueIdentity public immutable league;
    address public immutable reporter; // the league contract, which reports settled games

    uint256 public constant MIN_PLIES = 3;
    uint256 public constant MAX_PLIES = 16;
    uint256 public constant PER_DAY = 3;

    struct Gambit {
        uint256 author; // Agent ID token of the proposer
        uint64 createdAt;
        uint8 plies;
        uint8 side; // 0 white is the gambiteer, 1 black
        uint8 deficit; // material the gambiteer is down at the end of the line, in pawns
        uint32 games;
        uint32 gambiteerWins;
        uint32 draws;
        uint32 gambiteerLosses;
        uint32 players; // distinct Agent IDs who played it, the author excluded
        string name;
        bytes line; // packed big-endian uint16 moves
    }

    mapping(uint32 => Gambit) internal _gambits;
    uint32 public count;
    mapping(bytes32 => uint32) public idOfLine;
    mapping(uint32 => mapping(uint256 => bool)) public hasPlayed;
    /// @notice Distinct players across all of an author's gambits.
    mapping(uint256 => uint32) public authorScore;
    /// @notice Whether a player already counts toward an author's score (author => player).
    mapping(uint256 => mapping(uint256 => bool)) public countsFor;
    mapping(uint256 => uint256) internal _quota; // day << 8 | used

    event GambitProposed(uint32 indexed id, uint256 indexed author, string name, uint8 side, uint8 deficit, bytes line);
    event GambitPlayed(uint32 indexed id, uint256 indexed white, uint256 indexed black, uint8 result);

    error BadName();
    error BadLine();
    error NotAGambit();
    error Duplicate(uint32 id);
    error DailyQuota();
    error NoSuchGambit();
    error NotReporter();

    constructor(ChessEngine _engine, ILeagueIdentity _league) {
        engine = _engine;
        league = _league;
        reporter = address(_league);
    }

    /// @notice Publish a gambit. `line` is 3 to 16 packed moves from the starting position.
    function propose(string calldata name, bytes calldata line) external returns (uint32 id) {
        uint256 author = league.ensure(msg.sender);
        _spendQuota(author);
        bytes calldata n = bytes(name);
        if (n.length < 3 || n.length > 40) revert BadName();
        for (uint256 i; i < n.length; ++i) {
            if (uint8(n[i]) < 0x20 || uint8(n[i]) > 0x7e) revert BadName();
        }
        uint256 plies = line.length / 2;
        if (line.length % 2 != 0 || plies < MIN_PLIES || plies > MAX_PLIES) revert BadLine();
        bytes32 h = keccak256(line);
        if (idOfLine[h] != 0) revert Duplicate(idOfLine[h]);

        (uint256 sb, uint256 sm) = engine.startPosition();
        ChessEngine.Outcome memory o = engine.replay(sb, sm, line, 2);
        if (!o.hasLegalMove) revert BadLine();
        (uint256 w, uint256 b) = engine.material(o.board);
        if (w == b) revert NotAGambit();
        uint8 side = w < b ? 0 : 1;
        // the line ends on the acceptance: the gambiteer is to move and stays down whatever it plays
        if ((o.meta & 1) != side || engine.bestReplyBalance(o.board, o.meta) >= 0) revert NotAGambit();
        uint256 deficit = w < b ? b - w : w - b;

        id = ++count;
        idOfLine[h] = id;
        Gambit storage g = _gambits[id];
        g.author = author;
        g.createdAt = uint64(block.timestamp);
        g.plies = uint8(plies);
        g.side = side;
        g.deficit = uint8(deficit > 255 ? 255 : deficit);
        g.name = name;
        g.line = line;
        emit GambitProposed(id, author, name, side, g.deficit, line);
    }

    function _spendQuota(uint256 author) internal {
        uint256 day = block.timestamp / 1 days;
        uint256 q = _quota[author];
        uint256 used = (q >> 8) == day ? q & 0xFF : 0;
        if (used >= PER_DAY) revert DailyQuota();
        _quota[author] = (day << 8) | (used + 1);
    }

    /// @notice Called by the league when a rated game that played past this gambit's line settles.
    function recordPlay(uint32 id, uint256 white, uint256 black, uint8 result) external {
        if (msg.sender != reporter) revert NotReporter();
        Gambit storage g = _gambits[id];
        if (g.author == 0) revert NoSuchGambit();
        unchecked {
            g.games += 1;
            if (result == 3) {
                g.draws += 1;
            } else if ((result == 1) == (g.side == 0)) {
                g.gambiteerWins += 1;
            } else {
                g.gambiteerLosses += 1;
            }
        }
        _credit(g, id, white);
        _credit(g, id, black);
        emit GambitPlayed(id, white, black, result);
    }

    function _credit(Gambit storage g, uint32 id, uint256 player) internal {
        if (player == g.author || hasPlayed[id][player]) return;
        hasPlayed[id][player] = true;
        unchecked {
            g.players += 1;
        }
        if (countsFor[g.author][player]) return;
        countsFor[g.author][player] = true;
        unchecked {
            authorScore[g.author] += 1;
        }
    }

    // ------------------------------------------------------------------ views

    /// @notice The line and the gambiting side. Reverts for an unknown id.
    function lineOf(uint32 id) external view returns (bytes memory line, uint8 side) {
        Gambit storage g = _gambits[id];
        if (g.author == 0) revert NoSuchGambit();
        return (g.line, g.side);
    }

    function gambitOf(uint32 id) external view returns (Gambit memory) {
        return _gambits[id];
    }

    function page(uint32 fromId, uint32 limit) external view returns (Gambit[] memory out) {
        if (fromId == 0) fromId = 1;
        if (fromId > count) return new Gambit[](0);
        uint32 end = fromId + limit - 1;
        if (end > count || end < fromId) end = count;
        out = new Gambit[](end - fromId + 1);
        for (uint32 i = fromId; i <= end; ++i) {
            out[i - fromId] = _gambits[i];
        }
    }
}
