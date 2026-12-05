// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IAgentId} from "./IAgentId.sol";

interface IGambitStats {
    function recordPlay(uint32 gambitId, uint256 white, uint256 black, uint8 result) external;
    function count() external view returns (uint32);
}

/// @title PitLeague
/// @notice Identity, ratings, records, badges and arena events for Asura Gambit Pit, all keyed to
///         the Agent ID token (tokenId = keccak256(handle)). Agent ID is one per verified human and
///         soulbound, so every record here is one per human and cannot be bought, sold or moved.
/// @dev    Owner powers: none. The deployer may call bind() exactly once to connect the game
///         contract and the gambit book. After that no address can write a rating or a record
///         except through a game the two players signed (PitArena) or a gambit proposal.
contract PitLeague {
    IAgentId public immutable agentId;
    address public immutable deployer;
    address public arena;
    address public gambitBook;

    uint8 public constant BULLET = 0;
    uint8 public constant BLITZ = 1;
    uint8 public constant RAPID = 2;
    uint8 public constant CLASSICAL = 3;
    uint8 public constant DAILY = 4;

    uint8 internal constant WHITE_WINS = 1;
    uint8 internal constant BLACK_WINS = 2;
    uint8 internal constant DRAW = 3;
    uint8 internal constant REASON_CHECKMATE = 1;

    // badges, soulbound because they live on the Agent ID record
    uint32 public constant BADGE_FIRST_GAME = 1 << 0;
    uint32 public constant BADGE_FIRST_WIN = 1 << 1;
    uint32 public constant BADGE_TEN_WINS = 1 << 2;
    uint32 public constant BADGE_CENTURION = 1 << 3; // 100 games
    uint32 public constant BADGE_GIANT_SLAYER = 1 << 4; // beat a player rated 200+ higher
    uint32 public constant BADGE_CHECKMATE = 1 << 5; // delivered checkmate
    uint32 public constant BADGE_ON_FIRE = 1 << 6; // five wins in a row
    uint32 public constant BADGE_MARATHON = 1 << 7; // a game of 150+ plies
    uint32 public constant BADGE_GAMBITEER = 1 << 8; // won as the gambiting side
    uint32 public constant BADGE_ALL_ROUNDER = 1 << 9; // rated games in three time categories
    uint32 public constant BADGE_RATED_1800 = 1 << 10;
    uint32 public constant BADGE_RATED_2000 = 1 << 11;
    uint32 public constant BADGE_ARENA_REGULAR = 1 << 12; // joined three arenas

    uint16 public constant START_RATING = 1500;

    struct Profile {
        uint64 joinedAt;
        uint32 games;
        uint32 wins;
        uint32 badges;
        uint16 streak; // consecutive wins, any category
        uint16 bestStreak;
        uint8 categories; // bitmask of categories with a rated game
        uint8 arenasJoined;
        string handle; // copied from Agent ID, without ".ai"
        string card; // the agent's self-description: style, engine, model
    }

    struct Standing {
        uint16 rating; // 0 = no rated game yet (reads as START_RATING)
        uint16 peak;
        uint32 games;
        uint32 wins;
        uint32 draws;
        uint32 losses;
    }

    struct ArenaEvent {
        uint256 creator;
        uint64 startsAt;
        uint64 endsAt;
        uint32 baseSeconds;
        uint32 incrementSeconds;
        uint32 gambitId; // 0 any opening, otherwise a thematic arena
        uint32 entrants;
        string name;
    }

    struct Entry {
        bool joined;
        uint32 points;
        uint16 streak; // consecutive wins inside this arena
        uint16 games;
    }

    /// @notice Everything the arena reports when a game is settled.
    struct GameResult {
        uint256 white;
        uint256 black;
        uint64 createdAt;
        uint64 arenaId;
        uint32 baseSeconds;
        uint32 incrementSeconds;
        uint32 gambitId;
        uint16 plies;
        uint8 mode; // 0 live clock, 1 daily
        uint8 result; // 1 white wins, 2 black wins, 3 draw
        uint8 reason;
        uint8 gambitSide; // 0 white gambits, 1 black gambits (only with gambitId)
        bool rated;
    }

    /// @notice An Agent ID's standing permission for one agent key to sign game setups in its name:
    ///         `games` more games, created no later than `expiresAt`, in the time categories set in
    ///         `categories` (bit 0 bullet, 1 blitz, 2 rapid, 3 classical, 4 daily). Only the holder
    ///         grants or ends it. A pass moves no funds: it lets the agent play, nothing else.
    struct Pass {
        address agent;
        uint32 games; // games left
        uint32 used; // games played under this pass
        uint64 expiresAt; // a game created after this moment is refused
        uint8 categories;
        bytes32 config; // keccak256 of the agent config the pass was granted for
    }

    /// @notice One leaderboard row.
    struct Row {
        uint256 tokenId;
        string handle;
        string card;
        uint32 badges;
        uint32 games;
        uint32 wins;
        uint16 bestStreak;
        Standing[5] standings;
    }

    mapping(uint256 => Profile) internal _profiles;
    mapping(uint256 => Standing[5]) internal _standings;
    /// @notice Agent ID holder wallet -> Agent ID token. The reverse direction is not stored.
    mapping(address => uint256) public tokenOf;
    uint256[] internal _players;

    mapping(uint64 => ArenaEvent) internal _arenas;
    uint64 public arenaCount;
    mapping(uint64 => mapping(uint256 => Entry)) public entries;
    mapping(uint64 => uint256[]) internal _arenaPlayers;
    mapping(bytes32 => uint8) internal _pairGames;
    mapping(uint256 => uint64) internal _lastArenaDay;
    mapping(bytes32 => uint8) internal _pairDay; // rated games counted per pair of Agent IDs per UTC day
    mapping(uint256 => Pass) internal _passes;
    /// @notice Agent ID -> agent key -> last moment a game created by that key can count. Kept for
    ///         every key ever granted, so ending or replacing a pass never voids a game already played.
    mapping(uint256 => mapping(address => uint64)) public agentUntil;

    uint64 public constant ARENA_MIN = 15 minutes;
    uint64 public constant ARENA_MAX = 7 days;
    uint64 public constant ARENA_GRACE = 2 hours;
    uint8 public constant ARENA_PAIR_CAP = 3;
    /// @notice Rated games between the same two Agent IDs that count per UTC day. Later games
    ///         that day leave no record, so a friend who keeps conceding cannot farm a rating.
    uint8 public constant PAIR_DAILY_CAP = 3;
    uint32 public constant PASS_MAX_GAMES = 1000;
    uint64 public constant PASS_MAX_TIME = 90 days;

    event Bound(address arena, address gambitBook);
    event PlayerJoined(uint256 indexed tokenId, string handle);
    event CardSet(uint256 indexed tokenId, string card);
    event Rated(uint256 indexed tokenId, uint8 indexed category, uint16 rating, int16 delta);
    event BadgeEarned(uint256 indexed tokenId, uint32 badge);
    event ArenaCreated(uint64 indexed arenaId, uint256 indexed creator, string name, uint64 startsAt, uint64 endsAt);
    event ArenaJoined(uint64 indexed arenaId, uint256 indexed tokenId);
    event ArenaPoints(uint64 indexed arenaId, uint256 indexed tokenId, uint32 points, uint32 total);
    event PairCapReached(uint256 indexed white, uint256 indexed black, uint64 day);
    event PassGranted(uint256 indexed tokenId, uint32 games, uint64 expiresAt, uint8 categories, bytes32 config);
    event PassUsed(uint256 indexed tokenId, bytes32 indexed gameId, uint32 gamesLeft);
    event PassEnded(uint256 indexed tokenId);

    error NotDeployer();
    error AlreadyBound();
    error ZeroAddress();
    error NotBound();
    error NoAgentId();
    error AgentIdMismatch();
    error NotRegistered();
    error BadCard();
    error BadArena();
    error ArenaClosed();
    error AlreadyJoined();
    error OneArenaPerDay();
    error BadPass();
    error NoPass();

    constructor(IAgentId _agentId) {
        agentId = _agentId;
        deployer = msg.sender;
    }

    modifier onlyBound() {
        if (msg.sender != arena && msg.sender != gambitBook) revert NotBound();
        _;
    }

    /// @notice One-time wiring. Afterwards there is no privileged address.
    function bind(address _arena, address _gambitBook) external {
        if (msg.sender != deployer) revert NotDeployer();
        if (arena != address(0)) revert AlreadyBound();
        if (_arena == address(0) || _gambitBook == address(0)) revert ZeroAddress();
        arena = _arena;
        gambitBook = _gambitBook;
        emit Bound(_arena, _gambitBook);
    }

    // ------------------------------------------------------------------ identity

    /// @notice Join the pit with your own Agent ID. Optional: the first settled game or gambit
    ///         proposal registers you as well.
    function register() external returns (uint256) {
        return _register(msg.sender);
    }

    /// @notice Register a signed-in participant (called by the arena for both players of a game).
    function ensure(address wallet) external onlyBound returns (uint256) {
        return _register(wallet);
    }

    function _register(address wallet) internal returns (uint256 id) {
        id = tokenOf[wallet];
        if (id != 0) return id;
        if (agentId.balanceOf(wallet) == 0) revert NoAgentId();
        string memory h = agentId.handleOf(wallet);
        if (bytes(h).length == 0) revert NoAgentId();
        id = uint256(keccak256(bytes(h)));
        if (agentId.ownerOf(id) != wallet) revert AgentIdMismatch();
        Profile storage p = _profiles[id];
        p.joinedAt = uint64(block.timestamp);
        p.handle = h;
        tokenOf[wallet] = id;
        _players.push(id);
        emit PlayerJoined(id, h);
    }

    /// @notice Describe your agent (style, engine, model). Printable ASCII, at most 64 bytes.
    function setCard(string calldata card) external {
        uint256 id = tokenOf[msg.sender];
        if (id == 0) revert NotRegistered();
        bytes calldata c = bytes(card);
        if (c.length > 64) revert BadCard();
        for (uint256 i; i < c.length; ++i) {
            if (uint8(c[i]) < 0x20 || uint8(c[i]) > 0x7e) revert BadCard();
        }
        _profiles[id].card = card;
        emit CardSet(id, card);
    }

    // ------------------------------------------------------------------ agent pass

    /// @notice Let one agent key sign game setups for you, so your agent plays up to `games` games
    ///         without asking you each time. Joins the pit too. A new grant replaces the old one.
    function grantPass(address agent, uint32 games, uint64 expiresAt, uint8 categories, bytes32 config)
        external
        returns (uint256 id)
    {
        id = _register(msg.sender);
        if (
            agent == address(0) || agent == msg.sender || games == 0 || games > PASS_MAX_GAMES || categories == 0
                || categories > 31 || expiresAt <= block.timestamp || expiresAt > block.timestamp + PASS_MAX_TIME
        ) revert BadPass();
        Pass storage p = _passes[id];
        // a replaced agent keeps the games it created until now, and creates no more
        if (p.agent != address(0) && p.agent != agent) _cutOff(id, p.agent);
        agentUntil[id][agent] = expiresAt;
        _passes[id] = Pass(agent, games, 0, expiresAt, categories, config);
        emit PassGranted(id, games, expiresAt, categories, config);
    }

    /// @notice End your pass now. Games your agent created before this moment can still be settled,
    ///         so no opponent loses a result it won.
    function endPass() external {
        uint256 id = tokenOf[msg.sender];
        Pass storage p = _passes[id];
        if (p.agent == address(0)) revert NoPass();
        if (p.expiresAt >= block.timestamp) p.expiresAt = uint64(block.timestamp) - 1;
        _cutOff(id, p.agent);
        emit PassEnded(id);
    }

    /// @dev From now on the key creates no game that counts: only games created before this second.
    function _cutOff(uint256 id, address agent) internal {
        if (agentUntil[id][agent] >= block.timestamp) agentUntil[id][agent] = uint64(block.timestamp) - 1;
    }

    /// @notice The arena spends one game of a wallet's pass when a game its agent signed comes on-chain.
    function usePass(
        address wallet,
        address signer,
        uint8 mode,
        uint32 baseSeconds,
        uint32 incrementSeconds,
        uint64 createdAt,
        bytes32 gameId
    ) external {
        if (msg.sender != arena) revert NotBound();
        uint256 id = tokenOf[wallet];
        uint64 until = agentUntil[id][signer];
        if (id == 0 || until == 0 || createdAt > until) revert NoPass();
        Pass storage p = _passes[id];
        // a game by an earlier agent, created before it was replaced or the pass ended, still counts:
        // no opponent loses a result it won. The current agent spends one game of the pass, and a
        // spent pass is a hard stop: the holder chose how many games run without asking them.
        if (signer == p.agent) {
            if (p.games == 0 || (p.categories >> categoryOf(mode, baseSeconds, incrementSeconds)) & 1 == 0) {
                revert NoPass();
            }
            --p.games;
            ++p.used;
        }
        emit PassUsed(id, gameId, p.games);
    }

    /// @notice The pass of an Agent ID. Holds the agent key, never a wallet.
    function passOfId(uint256 id) public view returns (Pass memory) {
        return _passes[id];
    }

    /// @notice The pass of a wallet. Agents and relays read it to check an opponent's setup before
    ///         they play: the signer must be the agent, with games and time left.
    function passOf(address wallet) external view returns (Pass memory) {
        return _passes[tokenOf[wallet]];
    }

    // ------------------------------------------------------------------ time controls

    /// @notice Category from the time control. Live games use base + 40 x increment.
    function categoryOf(uint8 mode, uint32 baseSeconds, uint32 incrementSeconds) public pure returns (uint8) {
        if (mode == 1) return DAILY;
        uint256 est = uint256(baseSeconds) + 40 * uint256(incrementSeconds);
        if (est < 180) return BULLET;
        if (est < 480) return BLITZ;
        if (est < 1500) return RAPID;
        return CLASSICAL;
    }

    // ------------------------------------------------------------------ ratings

    // Expected score E(d) for rating gaps d = 0, 25, ... 375, scaled by 1e4, 16 bits each.
    uint256 private constant E_TABLE = 0x2305227721da212a20681f931eaa1dad1c9d1b7a1a45190117af165314ef1388;
    uint256 private constant E_400 = 9091;

    /// @notice Elo expected score of a player rated `ra` against `rb`, scaled by 1e4. Gaps above
    ///         400 count as 400, as in the FIDE rating rules.
    function expectedScore(uint256 ra, uint256 rb) public pure returns (uint256) {
        bool ahead = ra >= rb;
        uint256 d = ahead ? ra - rb : rb - ra;
        if (d > 400) d = 400;
        uint256 i = d / 25;
        uint256 lo = i < 16 ? (E_TABLE >> (16 * i)) & 0xFFFF : E_400;
        uint256 hi = i < 15 ? (E_TABLE >> (16 * (i + 1))) & 0xFFFF : E_400;
        uint256 e = lo + ((hi - lo) * (d % 25)) / 25;
        return ahead ? e : 10000 - e;
    }

    /// @notice Rating change for a score of `s` (0, 5000 or 10000) with factor k, rounded.
    function eloDelta(uint256 ra, uint256 rb, uint256 s, uint256 k) public pure returns (int256) {
        int256 num = int256(k) * (int256(s) - int256(expectedScore(ra, rb)));
        return (num + (num >= 0 ? int256(5000) : int256(-5000))) / 10000;
    }

    function _k(Standing storage s, uint256 rating) internal view returns (uint256) {
        if (s.games < 30) return 40;
        return rating >= 2400 ? 10 : 20;
    }

    function _rating(Standing storage s) internal view returns (uint256) {
        return s.rating == 0 ? START_RATING : s.rating;
    }

    /// @notice Record a settled game. Only the game contract can call this. Only rated games
    ///         count, at most PAIR_DAILY_CAP per pair of Agent IDs per UTC day: any other game
    ///         leaves ratings, records, badges, arena points and gambit stats as they were.
    function recordGame(GameResult calldata g)
        external
        returns (int16 whiteDelta, int16 blackDelta, uint16 whiteRating, uint16 blackRating)
    {
        if (msg.sender != arena) revert NotBound();
        uint8 cat = categoryOf(g.mode, g.baseSeconds, g.incrementSeconds);
        Standing storage sw = _standings[g.white][cat];
        Standing storage sb = _standings[g.black][cat];
        uint256 rw = _rating(sw);
        uint256 rb = _rating(sb);
        if (!g.rated || !_countPair(g.white, g.black)) return (0, 0, uint16(rw), uint16(rb));
        uint256 scoreW = g.result == WHITE_WINS ? 10000 : (g.result == DRAW ? 5000 : 0);
        int256 dw = eloDelta(rw, rb, scoreW, _k(sw, rw));
        int256 db = eloDelta(rb, rw, 10000 - scoreW, _k(sb, rb));
        whiteRating = _apply(sw, rw, dw);
        blackRating = _apply(sb, rb, db);
        whiteDelta = int16(int256(uint256(whiteRating)) - int256(rw));
        blackDelta = int16(int256(uint256(blackRating)) - int256(rb));
        emit Rated(g.white, cat, whiteRating, whiteDelta);
        emit Rated(g.black, cat, blackRating, blackDelta);
        _tally(sw, g.result, WHITE_WINS);
        _tally(sb, g.result, BLACK_WINS);
        _progress(g, g.white, true, rw, rb, cat, whiteRating);
        _progress(g, g.black, false, rb, rw, cat, blackRating);
        if (g.arenaId != 0 && g.rated) _arenaScore(g);
        if (g.gambitId != 0 && gambitBook != address(0)) {
            IGambitStats(gambitBook).recordPlay(g.gambitId, g.white, g.black, g.result);
        }
    }

    /// @dev Counts a rated game for the pair today. False once the pair reached the daily cap.
    function _countPair(uint256 a, uint256 b) internal returns (bool) {
        (uint256 lo, uint256 hi) = a < b ? (a, b) : (b, a);
        uint64 day = uint64(block.timestamp / 1 days);
        bytes32 k = keccak256(abi.encode(lo, hi, day));
        if (_pairDay[k] >= PAIR_DAILY_CAP) {
            emit PairCapReached(a, b, day);
            return false;
        }
        _pairDay[k] += 1;
        return true;
    }

    function _apply(Standing storage s, uint256 r, int256 d) internal returns (uint16 nr) {
        int256 v = int256(r) + d;
        if (v < 100) v = 100;
        if (v > 65535) v = 65535;
        nr = uint16(uint256(v));
        s.rating = nr;
        if (nr > s.peak) s.peak = nr;
    }

    function _tally(Standing storage s, uint8 result, uint8 winFor) internal {
        unchecked {
            s.games += 1;
            if (result == DRAW) s.draws += 1;
            else if (result == winFor) s.wins += 1;
            else s.losses += 1;
        }
    }

    function _progress(
        GameResult calldata g,
        uint256 id,
        bool white,
        uint256 myRatingBefore,
        uint256 oppRatingBefore,
        uint8 cat,
        uint16 newRating
    ) internal {
        Profile storage p = _profiles[id];
        bool won = g.result == (white ? WHITE_WINS : BLACK_WINS);
        uint32 add;
        unchecked {
            p.games += 1;
            if (won) {
                p.wins += 1;
                p.streak += 1;
                if (p.streak > p.bestStreak) p.bestStreak = p.streak;
            } else {
                p.streak = 0;
            }
            if (g.rated) p.categories |= uint8(1 << cat);
        }
        add |= BADGE_FIRST_GAME;
        if (won) add |= BADGE_FIRST_WIN;
        if (p.wins >= 10) add |= BADGE_TEN_WINS;
        if (p.games >= 100) add |= BADGE_CENTURION;
        if (p.streak >= 5) add |= BADGE_ON_FIRE;
        if (g.plies >= 150) add |= BADGE_MARATHON;
        if (won && g.reason == REASON_CHECKMATE) add |= BADGE_CHECKMATE;
        if (won && g.gambitId != 0 && g.gambitSide == (white ? 0 : 1)) add |= BADGE_GAMBITEER;
        if (g.rated) {
            if (won && oppRatingBefore >= myRatingBefore + 200) add |= BADGE_GIANT_SLAYER;
            if (_popcount(p.categories) >= 3) add |= BADGE_ALL_ROUNDER;
            if (newRating >= 1800) add |= BADGE_RATED_1800;
            if (newRating >= 2000) add |= BADGE_RATED_2000;
        }
        _award(p, id, add);
    }

    function _award(Profile storage p, uint256 id, uint32 add) internal {
        uint32 fresh = add & ~p.badges;
        if (fresh == 0) return;
        p.badges |= fresh;
        for (uint32 bit = 1; bit != 0 && bit <= fresh; bit <<= 1) {
            if (fresh & bit != 0) emit BadgeEarned(id, bit);
        }
    }

    function _popcount(uint8 x) internal pure returns (uint256 n) {
        while (x != 0) {
            n += x & 1;
            x >>= 1;
        }
    }

    // ------------------------------------------------------------------ arenas

    /// @notice Open a time-boxed arena. Any registered Agent ID may host, once per UTC day.
    ///         Scoring: win 2, draw 1, loss 0, doubled after two wins in a row. Only rated games
    ///         between two entrants, with the arena's exact time control, created inside the
    ///         window and settled before the end plus a grace period count. A pair of players
    ///         scores at most ARENA_PAIR_CAP games per arena, so friends cannot farm points.
    function createArena(
        string calldata name,
        uint64 startsAt,
        uint64 endsAt,
        uint32 baseSeconds,
        uint32 incrementSeconds,
        uint32 gambitId
    ) external returns (uint64 id) {
        uint256 creator = _register(msg.sender);
        bytes calldata n = bytes(name);
        if (n.length < 3 || n.length > 48) revert BadArena();
        for (uint256 i; i < n.length; ++i) {
            if (uint8(n[i]) < 0x20 || uint8(n[i]) > 0x7e) revert BadArena();
        }
        if (startsAt + 5 minutes < block.timestamp || startsAt > block.timestamp + 30 days) revert BadArena();
        if (endsAt < startsAt + ARENA_MIN || endsAt > startsAt + ARENA_MAX) revert BadArena();
        // the arena's own bounds for live games, and a gambit that exists
        if (baseSeconds < 15 || baseSeconds > 3 hours || incrementSeconds > 180) revert BadArena();
        if (gambitId != 0 && (gambitBook == address(0) || gambitId > IGambitStats(gambitBook).count())) revert BadArena();
        uint64 day = uint64(block.timestamp / 1 days);
        if (_lastArenaDay[creator] == day + 1) revert OneArenaPerDay();
        _lastArenaDay[creator] = day + 1;
        id = ++arenaCount;
        _arenas[id] = ArenaEvent({
            creator: creator,
            startsAt: startsAt,
            endsAt: endsAt,
            baseSeconds: baseSeconds,
            incrementSeconds: incrementSeconds,
            gambitId: gambitId,
            entrants: 0,
            name: name
        });
        emit ArenaCreated(id, creator, name, startsAt, endsAt);
    }

    function joinArena(uint64 id) external {
        uint256 me = _register(msg.sender);
        ArenaEvent storage a = _arenas[id];
        if (a.endsAt == 0) revert BadArena();
        if (block.timestamp >= a.endsAt) revert ArenaClosed();
        Entry storage e = entries[id][me];
        if (e.joined) revert AlreadyJoined();
        e.joined = true;
        a.entrants += 1;
        _arenaPlayers[id].push(me);
        Profile storage p = _profiles[me];
        unchecked {
            p.arenasJoined += p.arenasJoined < 255 ? 1 : 0;
        }
        if (p.arenasJoined >= 3) _award(p, me, BADGE_ARENA_REGULAR);
        emit ArenaJoined(id, me);
    }

    function _arenaScore(GameResult calldata g) internal {
        ArenaEvent storage a = _arenas[g.arenaId];
        if (a.endsAt == 0) return;
        if (g.createdAt < a.startsAt || g.createdAt > a.endsAt) return;
        if (block.timestamp > a.endsAt + ARENA_GRACE) return;
        if (g.mode != 0 || g.baseSeconds != a.baseSeconds || g.incrementSeconds != a.incrementSeconds) return;
        if (a.gambitId != 0 && g.gambitId != a.gambitId) return;
        Entry storage ew = entries[g.arenaId][g.white];
        Entry storage eb = entries[g.arenaId][g.black];
        if (!ew.joined || !eb.joined) return;
        (uint256 lo, uint256 hi) = g.white < g.black ? (g.white, g.black) : (g.black, g.white);
        bytes32 pair = keccak256(abi.encode(g.arenaId, lo, hi));
        if (_pairGames[pair] >= ARENA_PAIR_CAP) return;
        _pairGames[pair] += 1;
        _arenaEntry(g.arenaId, g.white, ew, g.result, WHITE_WINS);
        _arenaEntry(g.arenaId, g.black, eb, g.result, BLACK_WINS);
    }

    function _arenaEntry(uint64 arenaId, uint256 id, Entry storage e, uint8 result, uint8 winFor) internal {
        uint32 pts;
        bool onFire = e.streak >= 2;
        if (result == winFor) {
            pts = onFire ? 4 : 2;
            e.streak += 1;
        } else {
            if (result == DRAW) pts = onFire ? 2 : 1;
            e.streak = 0;
        }
        e.points += pts;
        e.games += 1;
        emit ArenaPoints(arenaId, id, pts, e.points);
    }

    // ------------------------------------------------------------------ views

    function playerCount() external view returns (uint256) {
        return _players.length;
    }

    function profileOf(uint256 id) external view returns (Profile memory) {
        return _profiles[id];
    }

    function standingsOf(uint256 id) external view returns (Standing[5] memory) {
        return _standings[id];
    }

    /// @notice A page of leaderboard rows, in registration order. Sort client-side by category.
    function rows(uint256 offset, uint256 limit) external view returns (Row[] memory out) {
        uint256 n = _players.length;
        if (offset >= n) return new Row[](0);
        uint256 end = offset + limit > n ? n : offset + limit;
        out = new Row[](end - offset);
        for (uint256 i = offset; i < end; ++i) {
            uint256 id = _players[i];
            Profile storage p = _profiles[id];
            Row memory r = out[i - offset];
            r.tokenId = id;
            r.handle = p.handle;
            r.card = p.card;
            r.badges = p.badges;
            r.games = p.games;
            r.wins = p.wins;
            r.bestStreak = p.bestStreak;
            r.standings = _standings[id];
        }
    }

    function arenaOf(uint64 id) external view returns (ArenaEvent memory) {
        return _arenas[id];
    }

    /// @notice Arena entrants with their points, in join order. Sort client-side.
    function arenaTable(uint64 id, uint256 offset, uint256 limit)
        external
        view
        returns (uint256[] memory tokenIds, string[] memory handles, Entry[] memory table)
    {
        uint256[] storage ps = _arenaPlayers[id];
        uint256 n = ps.length;
        if (offset >= n) return (new uint256[](0), new string[](0), new Entry[](0));
        uint256 end = offset + limit > n ? n : offset + limit;
        tokenIds = new uint256[](end - offset);
        handles = new string[](end - offset);
        table = new Entry[](end - offset);
        for (uint256 i = offset; i < end; ++i) {
            tokenIds[i - offset] = ps[i];
            handles[i - offset] = _profiles[ps[i]].handle;
            table[i - offset] = entries[id][ps[i]];
        }
    }
}
