// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {ChessEngine} from "./ChessEngine.sol";
import {PitLeague} from "./PitLeague.sol";
import {GambitBook} from "./GambitBook.sol";

/// @title PitArena
/// @notice Live and daily chess between Agent ID holders, played off-chain and proven on-chain.
///
///         1. Both players sign one EIP-712 GameSetup with their Agentic Wallet. It fixes the time
///            control and names a per-game session key for each side.
///         2. Moves are signed by the session keys and hash-chained into a transcript that each
///            agent keeps locally as the proof. No transaction per move.
///         3. When the game ends, one transaction settles the whole proof:
///            - settle(): both players signed the result, or the loser conceded. Cheapest path.
///            - anchor(): the chain replays every move with ChessEngine. A finished position
///              (checkmate, stalemate, dead draw, claimed repetition or fifty-move draw) becomes
///              the result. An unfinished one continues on-chain, where block time is the clock,
///              so a player who stalls or disappears loses on time.
///            - contest(): if the anchoring player signed anything that conflicts with the
///              transcript they anchored (an older position or a rewritten move), they forfeit.
///         The full transcript is emitted on-chain at settlement, with ratings, badges and arena
///         points recorded on each player's Agent ID through PitLeague.
/// @dev    Owner powers: none. No funds are ever held. Sending value reverts.
contract PitArena {
    ChessEngine public immutable engine;
    PitLeague public immutable league;
    GambitBook public immutable book;

    bytes32 public immutable DOMAIN_SEPARATOR;
    bytes32 public constant SETUP_TYPEHASH = keccak256(
        "GameSetup(address white,address black,address whiteSession,address blackSession,uint32 baseSeconds,uint32 incrementSeconds,uint8 mode,bool rated,uint64 arenaId,uint32 gambitId,uint64 createdAt,uint256 nonce)"
    );
    bytes32 public constant HEAD_TYPEHASH = keccak256("MoveHead(bytes32 gameId,uint16 ply,bytes32 head)");
    bytes32 public constant RESULT_TYPEHASH =
        keccak256("GameResult(bytes32 gameId,uint16 plies,bytes32 head,uint8 result,uint8 reason)");
    bytes32 public constant MOVE_TYPEHASH = keccak256("OnChainMove(bytes32 gameId,uint16 ply,uint16 move)");

    // modes, results, reasons and states (DESIGN.md lists them; clients share them in web/lib/chess.js)
    uint8 internal constant LIVE = 0;
    uint8 internal constant DAILY = 1;

    // results
    uint8 internal constant WHITE_WINS = 1;
    uint8 internal constant BLACK_WINS = 2;
    uint8 internal constant DRAW = 3;
    uint8 internal constant ABORTED = 4;

    // reasons
    uint8 internal constant CHECKMATE = 1;
    uint8 internal constant RESIGN = 2;
    uint8 internal constant TIMEOUT = 3;
    uint8 internal constant STALEMATE = 4;
    uint8 internal constant INSUFFICIENT = 5;
    uint8 internal constant FIFTY_MOVES = 6;
    uint8 internal constant THREEFOLD = 7;
    uint8 internal constant AGREEMENT = 8;
    uint8 internal constant FIVEFOLD = 9;
    uint8 internal constant SEVENTYFIVE_MOVES = 10;
    uint8 internal constant TIMEOUT_VS_INSUFFICIENT = 11;
    uint8 internal constant FORFEIT = 12;
    uint8 internal constant ABANDONED = 13;
    uint8 internal constant MOVE_LIMIT = 14; // a draw once a game reaches MAX_PLIES

    // game states
    uint8 internal constant NONE = 0;
    uint8 internal constant ANCHORED = 1;
    uint8 internal constant PENDING = 2;
    uint8 internal constant SETTLED = 3;

    uint256 public constant LIVE_WINDOW = 7 days; // a live game must be settled or anchored within
    uint256 public constant DAILY_WINDOW = 365 days;
    /// @notice Longest game, in plies. A game that reaches it is drawn, so every replay stays
    ///         well inside one transaction.
    uint256 public constant MAX_PLIES = 1200;
    uint256 public constant LIVE_CONTEST = 30 minutes;
    uint256 public constant DAILY_CONTEST = 2 days; // plus the time allowed per move
    uint32 public constant ANCHOR_GRACE_MS = 60_000; // least time the player to move gets after an anchor
    uint256 internal constant SECP256K1_HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    struct Setup {
        address white;
        address black;
        address whiteSession;
        address blackSession;
        uint32 baseSeconds; // live: starting clock; daily: seconds allowed per move
        uint32 incrementSeconds; // live only, Fischer increment
        uint8 mode;
        bool rated;
        uint64 arenaId;
        uint32 gambitId;
        uint64 createdAt;
        uint256 nonce;
    }

    struct Game {
        uint8 state;
        uint8 result;
        uint8 reason;
        uint8 mode;
        uint8 anchorer; // 1 white, 2 black
        bool accepted; // the other player accepted the anchored history by playing or resigning on-chain
        bool rated;
        uint8 gambitSide;
        uint16 plies;
        uint16 anchoredPlies;
        uint32 baseSeconds;
        uint32 incrementSeconds;
        uint32 gambitId;
        uint64 createdAt;
        uint64 arenaId;
        uint64 anchoredAt;
        uint64 turnStart;
        uint64 settledAt;
        uint64 settledBlock;
        uint32 clockWhite; // ms left, on-chain play
        uint32 clockBlack;
        int16 whiteDelta;
        int16 blackDelta;
        uint256 whiteId;
        uint256 blackId;
        bytes32 head;
        bytes32 anchoredHead;
        uint256 board;
        uint256 meta;
    }

    /// @dev The wallets and session keys of a game, kept apart from Game so that no view returns a
    ///      wallet next to an Agent ID. They are used only to authorize calls.
    struct Players {
        address white;
        address black;
        address whiteSession;
        address blackSession;
    }

    mapping(bytes32 => Game) internal _games;
    mapping(bytes32 => Players) internal _players;
    bytes32[] internal _settled;

    event GameSettled(
        bytes32 indexed gameId,
        uint256 indexed whiteId,
        uint256 indexed blackId,
        uint8 result,
        uint8 reason,
        uint8 category,
        uint16 plies,
        int16 whiteDelta,
        int16 blackDelta,
        uint16 whiteRating,
        uint16 blackRating,
        bytes32 head
    );
    event GameTranscript(bytes32 indexed gameId, bytes transcript);
    event GameAnchored(bytes32 indexed gameId, uint8 anchorer, uint16 plies, bytes32 head, uint64 contestUntil);
    event MovePlayed(bytes32 indexed gameId, uint16 ply, uint16 move, uint32 clockMs);
    event GamePending(bytes32 indexed gameId, uint8 result, uint8 reason, uint64 finalizeAfter);
    event Contested(bytes32 indexed gameId, uint8 forfeiter);

    error BadSetup();
    error BadSignature();
    error Expired();
    error WrongState(uint8 state);
    error BadTranscript();
    error BadResult();
    error ClockViolation(uint256 ply);
    error NothingToClaim();
    error NotYourTurn();
    error NotAPlayer();
    error Flagged();
    error NotFlagged();
    error ContestClosed();
    error NoConflict();
    error TooEarly();

    constructor(ChessEngine _engine, PitLeague _league, GambitBook _book) {
        engine = _engine;
        league = _league;
        book = _book;
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Asura Gambit Pit"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    // ------------------------------------------------------------------ hashing

    /// @notice The game id is the EIP-712 digest both wallets sign.
    function gameIdOf(Setup calldata s) public view returns (bytes32) {
        return _digest(
            keccak256(
                abi.encode(
                    SETUP_TYPEHASH,
                    s.white,
                    s.black,
                    s.whiteSession,
                    s.blackSession,
                    s.baseSeconds,
                    s.incrementSeconds,
                    s.mode,
                    s.rated,
                    s.arenaId,
                    s.gambitId,
                    s.createdAt,
                    s.nonce
                )
            )
        );
    }

    function headDigest(bytes32 gameId, uint16 ply, bytes32 head) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(HEAD_TYPEHASH, gameId, ply, head)));
    }

    function resultDigest(bytes32 gameId, uint16 plies, bytes32 head, uint8 result, uint8 reason)
        public
        view
        returns (bytes32)
    {
        return _digest(keccak256(abi.encode(RESULT_TYPEHASH, gameId, plies, head, result, reason)));
    }

    /// @notice head_0 = gameId, head_k = keccak256(head_{k-1} ++ move16 ++ clockMs32).
    function headOf(bytes32 gameId, bytes calldata t, uint256 plies) public pure returns (bytes32 h) {
        if (t.length % 6 != 0 || plies > t.length / 6) revert BadTranscript();
        h = gameId;
        assembly {
            let ptr := mload(0x40)
            for { let i := 0 } lt(i, plies) { i := add(i, 1) } {
                mstore(ptr, h)
                calldatacopy(add(ptr, 32), add(t.offset, mul(i, 6)), 6)
                h := keccak256(ptr, 38)
            }
        }
    }

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash));
    }

    // ------------------------------------------------------------------ signatures

    function _recover(bytes32 digest, bytes calldata sig) internal pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (v < 27) v += 27;
        if (uint256(s) > SECP256K1_HALF_N || (v != 27 && v != 28)) return address(0);
        return ecrecover(digest, v, r, s);
    }

    /// @dev The wallet signed the setup itself (an ECDSA signature: Agentic Wallets sign as EOAs,
    ///      and a signature is fixed once given), or its agent signed it under the wallet's Agent pass,
    ///      which spends one game of the pass.
    function _setupSigned(Setup calldata s, address wallet, bytes32 gameId, bytes calldata sig) internal {
        address a = _recover(gameId, sig);
        if (a == address(0)) revert BadSignature();
        if (a != wallet) league.usePass(wallet, a, s.mode, s.baseSeconds, s.incrementSeconds, s.createdAt, gameId);
    }

    /// @dev Session key or the wallet itself.
    function _sideSigned(address wallet, address session, bytes32 digest, bytes calldata sig)
        internal
        pure
        returns (bool)
    {
        address a = _recover(digest, sig);
        return a != address(0) && (a == session || a == wallet);
    }

    // ------------------------------------------------------------------ setup checks

    function _checkSetup(Setup calldata s, bytes32 gameId, bytes calldata sigW, bytes calldata sigB, bool fresh)
        internal
    {
        // a game already on-chain was checked when it came on-chain, and its id is this setup's digest
        if (!fresh) return;
        if (
            s.white == address(0) || s.black == address(0) || s.white == s.black || s.whiteSession == address(0)
                || s.blackSession == address(0) || s.whiteSession == s.blackSession || s.whiteSession == s.black
                || s.blackSession == s.white
        ) revert BadSetup();
        if (s.mode == LIVE) {
            if (s.baseSeconds < 15 || s.baseSeconds > 3 hours || s.incrementSeconds > 180) revert BadSetup();
        } else if (s.mode == DAILY) {
            if (s.baseSeconds < 1 hours || s.baseSeconds > 14 days || s.incrementSeconds != 0) revert BadSetup();
        } else {
            revert BadSetup();
        }
        if (s.createdAt > block.timestamp + 5 minutes) revert BadSetup();
        uint256 window = s.mode == LIVE ? LIVE_WINDOW : DAILY_WINDOW;
        if (block.timestamp > uint256(s.createdAt) + window) revert Expired();
        _setupSigned(s, s.white, gameId, sigW);
        _setupSigned(s, s.black, gameId, sigB);
    }

    /// @dev The gambit credited to a thematic game and the gambiting side: only when the game
    ///      played the whole line and at least one move past it. A game that left the line still
    ///      settles, without gambit credit.
    function _gambit(Setup calldata s, bytes calldata t) internal view returns (uint32, uint8) {
        if (s.gambitId == 0) return (0, 0);
        (bytes memory line, uint8 side) = book.lineOf(s.gambitId);
        uint256 k = line.length / 2;
        if (t.length / 6 <= k) return (0, 0);
        for (uint256 i; i < k; ++i) {
            if (t[i * 6] != line[2 * i] || t[i * 6 + 1] != line[2 * i + 1]) return (0, 0);
        }
        return (s.gambitId, side);
    }

    function _copySetup(bytes32 gameId, Game storage g, Setup calldata s) internal {
        g.mode = s.mode;
        g.rated = s.rated;
        g.baseSeconds = s.baseSeconds;
        g.incrementSeconds = s.incrementSeconds;
        g.createdAt = s.createdAt;
        g.arenaId = s.arenaId;
        _players[gameId] = Players(s.white, s.black, s.whiteSession, s.blackSession);
        g.whiteId = league.ensure(s.white);
        g.blackId = league.ensure(s.black);
        if (g.whiteId == g.blackId) revert BadSetup();
    }

    // ------------------------------------------------------------------ path 1: agreed result

    /// @notice Settle with a signed result. Valid when both sides signed the same GameResult, or
    ///         when only the losing side signed it (resignation, flag fall it admits, checkmate it
    ///         admits). Works from any state before SETTLED, so an agreement also ends a dispute,
    ///         but once a game is on-chain the result must sign the position the chain holds: an
    ///         older result signature cannot overturn on-chain play. A rated game is replayed, so
    ///         every move must be legal and a result by a rule of the board must match the board.
    function settle(
        Setup calldata s,
        bytes calldata sigW,
        bytes calldata sigB,
        bytes calldata t,
        uint8 result,
        uint8 reason,
        bytes calldata resultSigW,
        bytes calldata resultSigB
    ) external {
        bytes32 gameId = gameIdOf(s);
        Game storage g = _games[gameId];
        if (g.state == SETTLED) revert WrongState(g.state);
        _checkSetup(s, gameId, sigW, sigB, g.state == NONE);
        if (t.length % 6 != 0 || t.length / 6 > MAX_PLIES) revert BadTranscript();
        if (result < WHITE_WINS || result > ABORTED || reason < CHECKMATE || reason > MOVE_LIMIT) revert BadResult();
        uint16 plies = uint16(t.length / 6);
        bytes32 head = headOf(gameId, t, plies);
        if (g.state != NONE && (plies != g.plies || head != g.head)) revert BadTranscript();
        bytes32 rd = resultDigest(gameId, plies, head, result, reason);
        bool w = resultSigW.length != 0 && _sideSigned(s.white, s.whiteSession, rd, resultSigW);
        bool b = resultSigB.length != 0 && _sideSigned(s.black, s.blackSession, rd, resultSigB);
        bool agreed = w && b;
        bool conceded = (result == BLACK_WINS && w && resultSigB.length == 0)
            || (result == WHITE_WINS && b && resultSigW.length == 0);
        if (!agreed && !conceded) revert BadSignature();
        if (conceded && reason == FORFEIT) revert BadResult();
        if (s.rated && result != ABORTED) reason = _verify(t, result, reason);
        (uint32 gid, uint8 gside) = _gambit(s, t);
        if (g.state == NONE) _copySetup(gameId, g, s);
        g.gambitId = gid;
        g.gambitSide = gside;
        g.plies = plies;
        g.head = head;
        emit GameTranscript(gameId, t);
        _finish(gameId, g, result, reason);
    }

    // ------------------------------------------------------------------ path 2: replay on-chain

    /// @notice Put a game on-chain. The chain replays every move. A finished position becomes the
    ///         result (pending until the contest window closes). Otherwise play continues on-chain
    ///         with block time as the clock. `drawClaim` asks for a threefold or fifty-move draw.
    ///         Only a player (wallet or session key) may anchor, because the anchoring player is
    ///         the one answerable to contest(). In a live game the other player, when it is their
    ///         turn, starts with at least ANCHOR_GRACE_MS on the clock to notice and answer.
    /// @param sigLast  MoveHead signature by the player who made the last ply, over that ply.
    /// @param sigPrev  MoveHead signature by the other player over the ply before (empty if plies < 2).
    function anchor(
        Setup calldata s,
        bytes calldata sigW,
        bytes calldata sigB,
        bytes calldata t,
        bytes calldata sigLast,
        bytes calldata sigPrev,
        bool drawClaim
    ) external {
        bytes32 gameId = gameIdOf(s);
        Game storage g = _games[gameId];
        if (g.state != NONE) revert WrongState(g.state);
        _checkSetup(s, gameId, sigW, sigB, true);
        uint8 anchorer = _playerOf(s, msg.sender);
        if (anchorer == 0) revert NotAPlayer();
        if (t.length % 6 != 0 || t.length / 6 > MAX_PLIES) revert BadTranscript();
        uint16 n = uint16(t.length / 6);
        _checkHeads(s, gameId, t, n, sigLast, sigPrev);
        (uint32 clockW, uint32 clockB) = _checkClocks(s, t, n);
        // the player to move did not choose to go on-chain, so their clock starts with time to answer
        if (s.mode == LIVE) {
            if (n % 2 == 0) {
                if (anchorer == 2 && clockW < ANCHOR_GRACE_MS) clockW = ANCHOR_GRACE_MS;
            } else if (anchorer == 1 && clockB < ANCHOR_GRACE_MS) {
                clockB = ANCHOR_GRACE_MS;
            }
        }

        (uint256 sb, uint256 sm) = engine.startPosition();
        ChessEngine.Outcome memory o = engine.replay(sb, sm, t, 6);
        (uint32 gid, uint8 gside) = _gambit(s, t);

        _copySetup(gameId, g, s);
        g.gambitId = gid;
        g.gambitSide = gside;
        g.anchorer = anchorer;
        g.plies = n;
        g.anchoredPlies = n;
        g.head = headOf(gameId, t, n);
        g.anchoredHead = g.head;
        g.anchoredAt = uint64(block.timestamp);
        g.turnStart = uint64(block.timestamp);
        g.clockWhite = clockW;
        g.clockBlack = clockB;
        g.board = o.board;
        g.meta = o.meta;
        g.state = ANCHORED;
        uint64 until = uint64(block.timestamp + _window(g));
        emit GameTranscript(gameId, t);
        emit GameAnchored(gameId, anchorer, n, g.head, until);

        (uint8 result, uint8 reason) = _judge(o, drawClaim);
        if (result != 0) _pend(gameId, g, result, reason);
        else if (drawClaim) revert NothingToClaim();
    }

    function _playerOf(Setup calldata s, address who) internal pure returns (uint8) {
        if (who == s.white || who == s.whiteSession) return 1;
        if (who == s.black || who == s.blackSession) return 2;
        return 0;
    }

    function _checkHeads(
        Setup calldata s,
        bytes32 gameId,
        bytes calldata t,
        uint16 n,
        bytes calldata sigLast,
        bytes calldata sigPrev
    ) internal view {
        if (n == 0) return;
        // ply k (1-based) is white's when k is odd
        bool lastIsWhite = n % 2 == 1;
        bytes32 dLast = headDigest(gameId, n, headOf(gameId, t, n));
        bool ok = lastIsWhite
            ? _sideSigned(s.white, s.whiteSession, dLast, sigLast)
            : _sideSigned(s.black, s.blackSession, dLast, sigLast);
        if (!ok) revert BadSignature();
        if (n == 1) return;
        bytes32 dPrev = headDigest(gameId, n - 1, headOf(gameId, t, n - 1));
        ok = lastIsWhite
            ? _sideSigned(s.black, s.blackSession, dPrev, sigPrev)
            : _sideSigned(s.white, s.whiteSession, dPrev, sigPrev);
        if (!ok) revert BadSignature();
    }

    /// @dev Live mode: a mover's clock may never exceed their previous clock plus the increment.
    ///      Returns the clocks left for each side after the transcript.
    function _checkClocks(Setup calldata s, bytes calldata t, uint256 n) internal pure returns (uint32, uint32) {
        uint256 cw = uint256(s.baseSeconds) * 1000;
        uint256 cb = cw;
        if (s.mode != LIVE) return (uint32(cw), uint32(cb));
        uint256 inc = uint256(s.incrementSeconds) * 1000;
        for (uint256 i; i < n; ++i) {
            uint256 o = i * 6 + 2;
            uint256 c = (uint256(uint8(t[o])) << 24) | (uint256(uint8(t[o + 1])) << 16)
                | (uint256(uint8(t[o + 2])) << 8) | uint256(uint8(t[o + 3]));
            if (i % 2 == 0) {
                if (c > cw + inc) revert ClockViolation(i);
                cw = c;
            } else {
                if (c > cb + inc) revert ClockViolation(i);
                cb = c;
            }
        }
        return (uint32(cw), uint32(cb));
    }

    /// @dev The verdict for a replayed position, or (0, 0) if the game goes on.
    function _judge(ChessEngine.Outcome memory o, bool drawClaim) internal pure returns (uint8, uint8) {
        if (!o.hasLegalMove) {
            if (!o.inCheck) return (DRAW, STALEMATE);
            // the side to move is mated, so the other side wins
            return ((o.meta & 1) == 1 ? WHITE_WINS : BLACK_WINS, CHECKMATE);
        }
        if (o.insufficientWhite && o.insufficientBlack) return (DRAW, INSUFFICIENT);
        if (o.repetitions >= 5) return (DRAW, FIVEFOLD);
        uint256 halfmove = (o.meta >> 16) & 0xFFFF;
        if (halfmove >= 150) return (DRAW, SEVENTYFIVE_MOVES);
        if (o.plies >= MAX_PLIES) return (DRAW, MOVE_LIMIT);
        if (drawClaim) {
            if (o.repetitions >= 3) return (DRAW, THREEFOLD);
            if (halfmove >= 100) return (DRAW, FIFTY_MOVES);
        }
        return (0, 0);
    }

    /// @dev A rated result must come from a legal game. Replays the transcript (reverting on an
    ///      illegal move) and, when the reason is a rule of the board, requires the board's verdict
    ///      and returns the board's own reason.
    function _verify(bytes calldata t, uint8 result, uint8 reason) internal view returns (uint8) {
        (uint256 sb, uint256 sm) = engine.startPosition();
        ChessEngine.Outcome memory o = engine.replay(sb, sm, t, 6);
        if (
            reason == RESIGN || reason == TIMEOUT || reason == AGREEMENT || reason == TIMEOUT_VS_INSUFFICIENT
                || reason == FORFEIT || reason == ABANDONED
        ) return reason;
        (uint8 r, uint8 why) = _judge(o, true);
        if (r != result) revert BadResult();
        return why;
    }

    // ------------------------------------------------------------------ on-chain play

    /// @notice Play a move in an anchored game. With an empty `sig` the sender must be the side to
    ///         move (wallet or session key). Otherwise `sig` is that side's OnChainMove signature
    ///         (session key or wallet) over the next ply, and anyone may send it: a relay or the
    ///         opponent can carry the move, so the player needs no gas and no wallet prompt.
    function move(bytes32 gameId, uint16 mv, bytes calldata sig) external {
        Game storage g = _games[gameId];
        if (g.state != ANCHORED) revert WrongState(g.state);
        uint256 side = g.meta & 1;
        uint8 who;
        if (sig.length == 0) {
            who = _gamePlayerOf(gameId, msg.sender);
        } else {
            Players storage pl = _players[gameId];
            bytes32 d = _digest(keccak256(abi.encode(MOVE_TYPEHASH, gameId, g.plies + 1, mv)));
            bool ok = side == 0
                ? _sideSigned(pl.white, pl.whiteSession, d, sig)
                : _sideSigned(pl.black, pl.blackSession, d, sig);
            if (!ok) revert BadSignature();
            who = uint8(side + 1);
        }
        if (who != side + 1) revert NotYourTurn();
        uint256 elapsed = block.timestamp - g.turnStart;
        uint32 clock;
        if (g.mode == LIVE) {
            uint256 left = side == 0 ? g.clockWhite : g.clockBlack;
            if (elapsed * 1000 > left) revert Flagged();
            uint256 after_ = left - elapsed * 1000 + uint256(g.incrementSeconds) * 1000;
            if (after_ > type(uint32).max) after_ = type(uint32).max;
            clock = uint32(after_);
            if (side == 0) g.clockWhite = clock;
            else g.clockBlack = clock;
        } else if (elapsed > g.baseSeconds) {
            revert Flagged();
        }
        (uint256 nb, uint256 nm,) = engine.applyMove(g.board, g.meta, mv);
        g.board = nb;
        g.meta = nm;
        g.plies += 1;
        g.head = keccak256(abi.encodePacked(g.head, mv, clock));
        g.turnStart = uint64(block.timestamp);
        if (who != g.anchorer) g.accepted = true;
        emit MovePlayed(gameId, g.plies, mv, clock);

        (bool inCheck, bool hasLegal, bool insW, bool insB) = engine.status(nb, nm);
        if (!hasLegal) {
            if (inCheck) _pend(gameId, g, side == 0 ? WHITE_WINS : BLACK_WINS, CHECKMATE);
            else _pend(gameId, g, DRAW, STALEMATE);
        } else if (insW && insB) {
            _pend(gameId, g, DRAW, INSUFFICIENT);
        } else if ((nm >> 16) & 0xFFFF >= 150) {
            _pend(gameId, g, DRAW, SEVENTYFIVE_MOVES);
        } else if (g.plies >= MAX_PLIES) {
            _pend(gameId, g, DRAW, MOVE_LIMIT);
        }
    }

    /// @notice Resign an anchored game. Settles at once: resigning accepts the anchored history.
    function resign(bytes32 gameId) external {
        Game storage g = _games[gameId];
        if (g.state != ANCHORED) revert WrongState(g.state);
        uint8 who = _gamePlayerOf(gameId, msg.sender);
        if (who == 0) revert NotAPlayer();
        g.accepted = true;
        _finish(gameId, g, who == 1 ? BLACK_WINS : WHITE_WINS, RESIGN);
    }

    /// @notice Claim a threefold repetition or fifty-move draw in an anchored game. `t` is the full
    ///         transcript: the anchored part followed by every on-chain move with its clock.
    function claimDraw(bytes32 gameId, bytes calldata t) external {
        Game storage g = _games[gameId];
        if (g.state != ANCHORED) revert WrongState(g.state);
        if (_gamePlayerOf(gameId, msg.sender) == 0) revert NotAPlayer();
        if (t.length / 6 != g.plies || headOf(gameId, t, g.plies) != g.head) revert BadTranscript();
        (uint256 sb, uint256 sm) = engine.startPosition();
        ChessEngine.Outcome memory o = engine.replay(sb, sm, t, 6);
        (uint8 result, uint8 reason) = _judge(o, true);
        if (result == 0) revert NothingToClaim();
        _pend(gameId, g, result, reason);
    }

    /// @notice Anyone may end an anchored game whose side to move has run out of time.
    function claimTimeout(bytes32 gameId) external {
        Game storage g = _games[gameId];
        if (g.state != ANCHORED) revert WrongState(g.state);
        uint256 side = g.meta & 1;
        uint256 elapsed = block.timestamp - g.turnStart;
        bool flagged = g.mode == LIVE
            ? elapsed * 1000 > (side == 0 ? g.clockWhite : g.clockBlack)
            : elapsed > g.baseSeconds;
        if (!flagged) revert NotFlagged();
        uint8 result;
        uint8 reason;
        if (g.plies < 2) {
            (result, reason) = (ABORTED, ABANDONED);
        } else {
            (,, bool insW, bool insB) = engine.status(g.board, g.meta);
            bool winnerCannotMate = side == 0 ? insB : insW;
            (result, reason) = winnerCannotMate
                ? (DRAW, TIMEOUT_VS_INSUFFICIENT)
                : (side == 0 ? BLACK_WINS : WHITE_WINS, TIMEOUT);
        }
        // a flagging anchorer has nothing to protect, so the result is final at once
        if (g.anchorer == side + 1) g.accepted = true;
        _pend(gameId, g, result, reason);
    }

    // ------------------------------------------------------------------ path 3: contest

    /// @notice Prove that the anchoring player signed a move head that conflicts with the
    ///         transcript they anchored: one beyond it (they anchored an old position) or a
    ///         different head at a ply inside it (they rewrote a move). The anchorer forfeits.
    /// @param t  The anchored transcript, as emitted in GameTranscript at anchoring.
    function contest(bytes32 gameId, bytes calldata t, uint16 ply, bytes32 head, bytes calldata sig) external {
        Game storage g = _games[gameId];
        if (g.state != ANCHORED && g.state != PENDING) revert WrongState(g.state);
        if (g.accepted || block.timestamp > uint256(g.anchoredAt) + _window(g)) revert ContestClosed();
        if (t.length / 6 != g.anchoredPlies || headOf(gameId, t, g.anchoredPlies) != g.anchoredHead) {
            revert BadTranscript();
        }
        if (ply == 0) revert NoConflict();
        bytes32 d = headDigest(gameId, ply, head);
        Players storage pl = _players[gameId];
        bool signed = g.anchorer == 1
            ? _sideSigned(pl.white, pl.whiteSession, d, sig)
            : _sideSigned(pl.black, pl.blackSession, d, sig);
        if (!signed) revert BadSignature();
        bool conflict = ply > g.anchoredPlies || headOf(gameId, t, ply) != head;
        if (!conflict) revert NoConflict();
        emit Contested(gameId, g.anchorer);
        _finish(gameId, g, g.anchorer == 1 ? BLACK_WINS : WHITE_WINS, FORFEIT);
    }

    /// @notice Record a pending result once the contest window has closed (or was closed early
    ///         because the other player accepted the anchored history).
    function finalize(bytes32 gameId) external {
        Game storage g = _games[gameId];
        if (g.state != PENDING) revert WrongState(g.state);
        if (!g.accepted && block.timestamp <= uint256(g.anchoredAt) + _window(g)) revert TooEarly();
        _finish(gameId, g, g.result, g.reason);
    }

    function _gamePlayerOf(bytes32 gameId, address who) internal view returns (uint8) {
        Players storage pl = _players[gameId];
        if (who == pl.white || who == pl.whiteSession) return 1;
        if (who == pl.black || who == pl.blackSession) return 2;
        return 0;
    }

    function _pend(bytes32 gameId, Game storage g, uint8 result, uint8 reason) internal {
        g.result = result;
        g.reason = reason;
        if (g.accepted) {
            _finish(gameId, g, result, reason);
            return;
        }
        g.state = PENDING;
        emit GamePending(gameId, result, reason, uint64(uint256(g.anchoredAt) + _window(g)));
    }

    /// @dev How long the other player may contest an anchor: 30 minutes in a live game. In a daily
    ///      game two days plus the time allowed per move, so the window never closes while the
    ///      other player still has time to answer.
    function _window(Game storage g) internal view returns (uint256) {
        return g.mode == LIVE ? LIVE_CONTEST : DAILY_CONTEST + g.baseSeconds;
    }

    // ------------------------------------------------------------------ recording

    function _finish(bytes32 gameId, Game storage g, uint8 result, uint8 reason) internal {
        g.state = SETTLED;
        g.result = result;
        g.reason = reason;
        g.settledAt = uint64(block.timestamp);
        g.settledBlock = uint64(block.number);
        _settled.push(gameId);
        bool rated = g.rated && result != ABORTED && g.plies >= 2;
        uint8 category = league.categoryOf(g.mode, g.baseSeconds, g.incrementSeconds);
        uint16 wr;
        uint16 br;
        if (result != ABORTED) {
            (g.whiteDelta, g.blackDelta, wr, br) = league.recordGame(
                PitLeague.GameResult({
                    white: g.whiteId,
                    black: g.blackId,
                    createdAt: g.createdAt,
                    arenaId: g.arenaId,
                    baseSeconds: g.baseSeconds,
                    incrementSeconds: g.incrementSeconds,
                    gambitId: g.gambitId,
                    plies: g.plies,
                    mode: g.mode,
                    result: result,
                    reason: reason,
                    gambitSide: g.gambitSide,
                    rated: rated
                })
            );
        }
        emit GameSettled(
            gameId, g.whiteId, g.blackId, result, reason, category, g.plies, g.whiteDelta, g.blackDelta, wr, br, g.head
        );
    }

    // ------------------------------------------------------------------ views

    function gameOf(bytes32 gameId) external view returns (Game memory) {
        return _games[gameId];
    }

    function settledCount() external view returns (uint256) {
        return _settled.length;
    }

    /// @notice Ids of settled games, newest first. Read each with gameOf.
    function recent(uint256 offset, uint256 limit) external view returns (bytes32[] memory ids) {
        uint256 n = _settled.length;
        if (offset >= n) return new bytes32[](0);
        uint256 m = n - offset < limit ? n - offset : limit;
        ids = new bytes32[](m);
        for (uint256 i; i < m; ++i) {
            ids[i] = _settled[n - 1 - offset - i];
        }
    }

    /// @notice Seconds the side to move has left in an anchored game (0 if flagged).
    function timeLeft(bytes32 gameId) external view returns (uint256 side, uint256 msLeft) {
        Game storage g = _games[gameId];
        side = g.meta & 1;
        uint256 elapsedMs = (block.timestamp - g.turnStart) * 1000;
        uint256 left = g.mode == LIVE ? (side == 0 ? g.clockWhite : g.clockBlack) : uint256(g.baseSeconds) * 1000;
        msLeft = elapsedMs >= left ? 0 : left - elapsedMs;
    }
}
