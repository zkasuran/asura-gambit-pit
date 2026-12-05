// Read-only chain access for the web app: eth_call and eth_getLogs over JSON-RPC, decoded with
// the in-house ABI codec. Nothing here signs or sends anything.
import { decode, encodeCall, keccak256, utf8 } from "./lib/abi.js";

const CFG = window.CHESS_CONFIG || {};
const isAddr = (a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);

export const config = CFG;
export const live = () => isAddr(CFG.arena) && isAddr(CFG.league);

let rpcId = 0;
export async function rpc(method, params) {
  const url = CFG.rpc || "/rpc";
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
      signal: ctrl.signal,
    });
    const j = await r.json();
    if (j.error) throw new Error(j.error.message || "rpc error");
    return j.result;
  } finally {
    clearTimeout(t);
  }
}

async function call(to, signature, args, returns) {
  const data = encodeCall(signature, args);
  const out = await rpc("eth_call", [{ to, data }, "latest"]);
  return decode(returns, out);
}

const STANDING = "tuple(uint16,uint16,uint32,uint32,uint32,uint32)";
// PitArena.Game: no wallet next to an Agent ID, only the token ids
const GAME =
  "tuple(uint8,uint8,uint8,uint8,uint8,bool,bool,uint8,uint16,uint16,uint32,uint32,uint32,uint64,uint64,uint64,uint64,uint64,uint64,uint32,uint32,int16,int16,uint256,uint256,bytes32,bytes32,uint256,uint256)";
const GAMBIT = "tuple(uint256,uint64,uint8,uint8,uint8,uint32,uint32,uint32,uint32,uint32,string,bytes)";

const standing = (s) => ({ rating: Number(s[0]), peak: Number(s[1]), games: Number(s[2]), wins: Number(s[3]), draws: Number(s[4]), losses: Number(s[5]) });

export async function leaderboardRows() {
  const [count] = await call(CFG.league, "playerCount()", [], ["uint256"]);
  const rows = [];
  for (let off = 0n; off < count; off += 100n) {
    const [page] = await call(CFG.league, "rows(uint256,uint256)", [off, 100], [`tuple(uint256,string,string,uint32,uint32,uint32,uint16,${STANDING}[5])[]`]);
    for (const r of page) {
      rows.push({ tokenId: r[0], handle: r[1], card: r[2], badges: Number(r[3]), games: Number(r[4]), wins: Number(r[5]), bestStreak: Number(r[6]), standings: r[7].map(standing) });
    }
  }
  return rows;
}

export const tokenIdOfName = (name) => BigInt(keccak256(utf8(String(name).trim().toLowerCase().replace(/\.ai$/, ""))));

export async function profileByName(name) {
  const id = tokenIdOfName(name);
  const [p] = await call(CFG.league, "profileOf(uint256)", [id], ["tuple(uint64,uint32,uint32,uint32,uint16,uint16,uint8,uint8,string,string)"]);
  if (Number(p[0]) === 0) return null;
  const [s] = await call(CFG.league, "standingsOf(uint256)", [id], [`${STANDING}[5]`]);
  return { tokenId: id, joinedAt: Number(p[0]), games: Number(p[1]), wins: Number(p[2]), badges: Number(p[3]), streak: Number(p[4]), bestStreak: Number(p[5]), handle: p[8], card: p[9], standings: s.map(standing) };
}

/// The Agent pass of an Agent ID, by its name: the agent key it names (never a wallet), games left,
/// games played, the end date, the time categories and the approved config's hash.
export async function passOfName(name) {
  const id = tokenIdOfName(name);
  const [p] = await call(CFG.league, "passOfId(uint256)", [id], ["tuple(address,uint32,uint32,uint64,uint8,bytes32)"]);
  const none = /^0x0{40}$/i.test(p[0]);
  return { tokenId: id, active: !none, agent: p[0], games: Number(p[1]), used: Number(p[2]), expiresAt: Number(p[3]), categories: Number(p[4]), config: p[5] };
}

const walletNames = new Map();
/// The Agent ID name of a wallet ("alice" for alice.ai), read from the Agent ID contract, or "".
/// Pages show the name only, never the wallet.
export async function nameOfWallet(wallet) {
  if (!isAddr(wallet) || !isAddr(CFG.agentId)) return "";
  const k = wallet.toLowerCase();
  if (walletNames.has(k)) return walletNames.get(k);
  const p = call(CFG.agentId, "handleOf(address)", [wallet], ["string"]).then(([h]) => h || "").catch(() => "");
  walletNames.set(k, p);
  return p;
}

const handleCache = new Map();
export async function handleOf(tokenId) {
  const k = String(tokenId);
  if (handleCache.has(k)) return handleCache.get(k);
  const [p] = await call(CFG.league, "profileOf(uint256)", [tokenId], ["tuple(uint64,uint32,uint32,uint32,uint16,uint16,uint8,uint8,string,string)"]);
  const h = p[8] || "?";
  handleCache.set(k, h);
  return h;
}

/// On-chain state of a game: 0 none, 1 anchored, 2 pending, 3 settled.
export async function gameState(gameId) {
  const [g] = await call(CFG.arena, "gameOf(bytes32)", [gameId], [GAME]);
  return { state: Number(g[0]), result: Number(g[1]), reason: Number(g[2]), settledBlock: Number(g[18]) };
}

/// The raw PitArena.gameOf tuple, read by field position (see dispute.gameFromChain).
export async function gameRaw(gameId) {
  const [g] = await call(CFG.arena, "gameOf(bytes32)", [gameId], [GAME]);
  return g;
}

const hexBlock = (n) => "0x" + n.toString(16);
export const blockNumber = async () => Number(await rpc("eth_blockNumber", []));

/// Timestamp of the latest block: the clock PitArena uses.
export async function chainTime() {
  const b = await rpc("eth_getBlockByNumber", ["latest", false]);
  return Number(b.timestamp);
}

/// The transcript a game was anchored with, and its block, read backwards from the latest block.
export async function anchoredTranscript(gameId, plies) {
  const latest = await blockNumber();
  for (let hi = latest, i = 0; hi >= 0 && i < 200; hi -= 5000, i++) {
    const lo = Math.max(0, hi - 4999);
    const logs = await rpc("eth_getLogs", [{ address: CFG.arena, topics: [T_TRANSCRIPT, gameId], fromBlock: hexBlock(lo), toBlock: hexBlock(hi) }]);
    for (const l of logs.reverse()) {
      const [t] = decode(["bytes"], l.data);
      if ((t.length - 2) / 12 === plies) return { transcript: t, block: Number(l.blockNumber) };
    }
    if (lo === 0) break;
  }
  return null;
}

/// Moves played on-chain in an anchored game between two blocks (inclusive).
export async function movesPlayed(gameId, fromBlock, toBlock) {
  const out = [];
  for (let lo = fromBlock; lo <= toBlock; lo += 5000) {
    const hi = Math.min(toBlock, lo + 4999);
    const logs = await rpc("eth_getLogs", [{ address: CFG.arena, topics: [T_MOVE, gameId], fromBlock: hexBlock(lo), toBlock: hexBlock(hi) }]);
    for (const l of logs) {
      const [ply, move, clock] = decode(["uint16", "uint16", "uint32"], l.data);
      out.push({ ply: Number(ply), move: Number(move), clock: Number(clock) });
    }
  }
  return out;
}

/// Counts for the home scene, straight from the contracts: rated agents, settled games and published
/// gambits. A count that cannot be read is left out, so the page shows its label only.
export async function heroStats() {
  if (!live()) return {};
  const read = (to, sig, type) => (isAddr(to) ? call(to, sig, [], [type]).then(([n]) => Number(n)) : Promise.reject(new Error("no contract")));
  const [players, games, gambits] = await Promise.allSettled([
    read(CFG.league, "playerCount()", "uint256"),
    read(CFG.arena, "settledCount()", "uint256"),
    read(CFG.gambitBook, "count()", "uint32"),
  ]);
  const out = {};
  if (players.status === "fulfilled") out.players = players.value;
  if (games.status === "fulfilled") out.games = games.value;
  if (gambits.status === "fulfilled") out.gambits = gambits.value;
  return out;
}

export async function recentGames(limit = 20) {
  const [ids] = await call(CFG.arena, "recent(uint256,uint256)", [0, limit], ["bytes32[]"]);
  const list = await Promise.all(ids.map((id) => gameRaw(id)));
  return ids.map((id, i) => {
    const g = list[i];
    return {
      gameId: id, state: Number(g[0]), result: Number(g[1]), reason: Number(g[2]), mode: Number(g[3]), rated: g[6],
      plies: Number(g[8]), baseSeconds: Number(g[10]), incrementSeconds: Number(g[11]), gambitId: Number(g[12]),
      anchoredAt: Number(g[15]), settledAt: Number(g[17]), settledBlock: Number(g[18]),
      whiteDelta: Number(g[21]), blackDelta: Number(g[22]), whiteId: g[23], blackId: g[24],
    };
  });
}

const T_TRANSCRIPT = keccak256(utf8("GameTranscript(bytes32,bytes)"));
const T_MOVE = keccak256(utf8("MovePlayed(bytes32,uint16,uint16,uint32)"));

/// The moves of a settled game, from the transcript event plus any on-chain moves.
export async function gameMoves(g) {
  const span = g.anchoredAt ? Math.ceil((g.settledAt - g.anchoredAt) / 0.4) + 200 : 0;
  const from = Math.max(0, g.settledBlock - span);
  let transcript = null;
  const tail = [];
  for (let lo = from; lo <= g.settledBlock; lo += 5000) {
    const hi = Math.min(g.settledBlock, lo + 4999);
    const logs = await rpc("eth_getLogs", [{ address: CFG.arena, topics: [[T_TRANSCRIPT, T_MOVE], g.gameId], fromBlock: "0x" + lo.toString(16), toBlock: "0x" + hi.toString(16) }]);
    for (const l of logs) {
      if (l.topics[0] === T_TRANSCRIPT) {
        if (transcript === null) [transcript] = decode(["bytes"], l.data);
      } else {
        const [ply, move] = decode(["uint16", "uint16", "uint32"], l.data);
        tail.push({ ply: Number(ply), move: Number(move) });
      }
    }
  }
  if (transcript === null) throw new Error("transcript not found in the scanned blocks");
  const h = transcript.replace(/^0x/, "");
  const moves = [];
  for (let i = 0; i + 12 <= h.length; i += 12) moves.push(parseInt(h.slice(i, i + 4), 16));
  for (const t of tail.sort((a, b) => a.ply - b.ply)) if (t.ply === moves.length + 1) moves.push(t.move);
  return moves;
}

export async function gambits() {
  if (!isAddr(CFG.gambitBook)) return [];
  const [count] = await call(CFG.gambitBook, "count()", [], ["uint32"]);
  if (Number(count) === 0) return [];
  const [page] = await call(CFG.gambitBook, "page(uint32,uint32)", [1, 100], [`${GAMBIT}[]`]);
  return page.map((g, i) => ({
    id: i + 1, author: g[0], createdAt: Number(g[1]), plies: Number(g[2]), side: Number(g[3]), deficit: Number(g[4]),
    games: Number(g[5]), gambiteerWins: Number(g[6]), draws: Number(g[7]), gambiteerLosses: Number(g[8]), players: Number(g[9]), name: g[10], line: g[11],
  }));
}

export async function arenas(limit = 12) {
  const [count] = await call(CFG.league, "arenaCount()", [], ["uint64"]);
  const out = [];
  for (let id = Number(count); id >= 1 && out.length < limit; id--) {
    const [a] = await call(CFG.league, "arenaOf(uint64)", [id], ["tuple(uint256,uint64,uint64,uint32,uint32,uint32,uint32,string)"]);
    const [ids, handles, table] = await call(CFG.league, "arenaTable(uint64,uint256,uint256)", [id, 0, 200], ["uint256[]", "string[]", "tuple(bool,uint32,uint16,uint16)[]"]);
    const standings = ids.map((t, i) => ({ handle: handles[i], points: Number(table[i][1]), streak: Number(table[i][2]), games: Number(table[i][3]) })).sort((x, y) => y.points - x.points);
    out.push({ id, startsAt: Number(a[1]), endsAt: Number(a[2]), baseSeconds: Number(a[3]), incrementSeconds: Number(a[4]), gambitId: Number(a[5]), entrants: Number(a[6]), name: a[7], standings });
  }
  return out;
}
