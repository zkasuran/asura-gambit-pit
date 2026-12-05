#!/usr/bin/env node
// Asura Gambit Pit relay.
//
// An untrusted pipe for signed game messages: every message is a signature the players made, so
// the relay cannot forge a move or a result, only refuse to deliver one (and then the players fall
// back to the chain). Anyone can run a relay. It also serves:
//   - the lobby (open seeks by time control) and live game streams (Server-Sent Events)
//   - the static web app and a read-only JSON-RPC proxy, so the browser talks to one origin
//   - x402-paid agent services on BNB Chain: game review, and a settlement relay that pays gas
//   - a dispute relay for games on-chain: session-signed moves, contests, timeout claims, finalize
//
// Usage: node relay.js --config ../deployed.json [--port 8787]
// Env:   RELAYER_KEY       key that pays gas for /x402/settle, /api/chain and the local facilitator
//        X402_PAY_TO       merchant address for x402 payments (default: relayer address)
//        X402_FACILITATOR  "local" (default) or "b402"; B402_BASE, B402_CLIENT_ID, B402_API_KEY, B402_PEM
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { Contract, Interface, JsonRpcProvider, NonceManager, Wallet } from "ethers";
import { GameSession } from "../web/lib/session.js";
import * as P from "../web/lib/protocol.js";
import { selector } from "../web/lib/abi.js";
import * as chess from "../web/lib/chess.js";
import { review } from "./lib/review.js";
import { BSC_ASSETS, LocalFacilitator, RemoteFacilitator, paymentRequired, withPayment } from "./lib/x402.js";
import { ARENA_ABI, LEAGUE_ABI, passFrom } from "./lib/chain.js";
import { HOSTED_BRAIN, createHost } from "./lib/host.js";
import { createDesigner } from "./lib/designer.js";
import { HOSTED_KINDS } from "./lib/notify.js";
import { homedir } from "node:os";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8" };
const READ_METHODS = new Set(["eth_chainId", "eth_blockNumber", "eth_call", "eth_getLogs", "eth_getBlockByNumber", "eth_getTransactionReceipt", "eth_getCode"]);
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const HEX = /^0x[0-9a-fA-F]*$/;
const MAX_SUBS_PER_CHANNEL = 200; // live viewers of one game or the lobby
const MAX_SUBS_PER_IP = 32;
const MAX_LOG = 3000; // messages kept per game: a game at the ply cap needs about 2,500
const CHAT_PER_SIDE = 200; // chat lines per player per game
const CHAT_GAP_MS = 1000; // at most one chat line per player per second

function json(res, status, body, extra = {}) {
  res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*", ...extra });
  res.end(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

async function body(req, limit = 64 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("invalid JSON"), { status: 400 });
  }
}

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

/// Same bounds as PitArena._checkSetup, so the relay never pairs a game the chain would refuse.
function checkTimeControl(base, inc, mode) {
  if (mode === P.LIVE) {
    if (!(base >= 15 && base <= 10800 && inc >= 0 && inc <= 180)) throw bad("time control out of range");
  } else if (mode === P.DAILY) {
    if (!(base >= 3600 && base <= 14 * 86400 && inc === 0)) throw bad("daily time control out of range");
  } else throw bad("mode must be 0 (live) or 1 (daily)");
}

export function createRelay(opts) {
  const cfg = opts.config;
  const webRoot = resolve(opts.webRoot || join(HERE, "..", "web"));
  const provider = cfg.rpc && !cfg.rpc.startsWith("/") ? new JsonRpcProvider(cfg.upstreamRpc || cfg.rpc) : null;
  const upstreamRpc = cfg.upstreamRpc || cfg.rpc;
  const relayerWallet = opts.relayerKey && provider ? new Wallet(opts.relayerKey, provider) : null;
  const relayer = relayerWallet ? new NonceManager(relayerWallet) : null;
  const relayerAddress = relayerWallet ? relayerWallet.address : null;
  const arenaIface = new Interface(ARENA_ABI);
  const arenaReader = provider ? new Contract(cfg.arena, ARENA_ABI, provider) : null;
  const leagueReader = provider && cfg.league ? new Contract(cfg.league, LEAGUE_ABI, provider) : null;
  // the relay settles every finished game itself and pays the gas, so nobody approves a settlement
  const autoSettle = !!(relayer && opts.autoSettle !== false);
  const settleBudget = { hour: 0, n: 0, max: opts.maxAutoSettlePerHour || 600 };
  const settleSelector = arenaIface.getFunction("settle").selector;

  const x = opts.x402 || {};
  const payTo = x.payTo || relayerAddress;
  const assets = x.assets || [BSC_ASSETS.USD1, BSC_ASSETS.U];
  const prices = { review: x.reviewPrice || "10000000000000000", settle: x.settlePrice || "20000000000000000" };
  let facilitator = null;
  if (x.facilitator === "b402") facilitator = new RemoteFacilitator({ base: x.b402Base, auth: x.b402Auth });
  else if (provider && relayer) facilitator = new LocalFacilitator({ provider, signer: relayer });

  const seeks = new Map();
  const pairings = new Map(); // seek id -> paired message, replayed to late subscribers
  const games = new Map();
  const subs = new Map();
  const subsByIp = new Map();
  const hits = new Map();

  function publish(channel, msg) {
    const set = subs.get(channel);
    if (!set) return;
    const line = `data: ${JSON.stringify(msg)}\n\n`;
    for (const res of set) res.write(line);
  }

  // Behind a reverse proxy (TRUST_PROXY=1) the client is the right-most X-Forwarded-For entry, the
  // one the proxy added. The pit's own hosted agents carry a per-start token and share no IP limit.
  const hostToken = randomBytes(16).toString("hex");
  const fromHost = (req) => req.headers["x-pit-host"] === hostToken;
  function clientIp(req) {
    if (opts.trustProxy) {
      const xff = String(req.headers["x-forwarded-for"] || "").split(",").map((x) => x.trim()).filter(Boolean);
      if (xff.length) return xff[xff.length - 1];
    }
    return req.socket.remoteAddress || "?";
  }

  function subscribe(req, res, channel) {
    const ip = fromHost(req) ? "host" : clientIp(req);
    if ((subs.get(channel)?.size || 0) >= MAX_SUBS_PER_CHANNEL || (ip !== "host" && (subsByIp.get(ip) || 0) >= MAX_SUBS_PER_IP)) {
      return json(res, 429, { error: "too many live connections" });
    }
    subsByIp.set(ip, (subsByIp.get(ip) || 0) + 1);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "access-control-allow-origin": "*" });
    res.write(": connected\n\n");
    if (!subs.has(channel)) subs.set(channel, new Set());
    subs.get(channel).add(res);
    if (channel.startsWith("game:")) {
      const room = games.get(channel.slice(5));
      if (room) for (const m of room.log) res.write(`data: ${JSON.stringify(m)}\n\n`);
    }
    if (channel === "lobby") res.write(`data: ${JSON.stringify({ type: "lobby", seeks: publicSeeks() })}\n\n`);
    if (channel.startsWith("seek:") && pairings.has(channel.slice(5))) res.write(`data: ${JSON.stringify(pairings.get(channel.slice(5)))}\n\n`);
    const ping = setInterval(() => res.write(": ping\n\n"), 15000);
    req.on("close", () => {
      clearInterval(ping);
      subs.get(channel)?.delete(res);
      if (subs.get(channel)?.size === 0) subs.delete(channel);
      const n = (subsByIp.get(ip) || 1) - 1;
      if (n <= 0) subsByIp.delete(ip);
      else subsByIp.set(ip, n);
    });
  }

  const publicSeeks = () => [...seeks.values()].map(({ token, ...s }) => s);

  function limited(req) {
    if (fromHost(req)) return false;
    const ip = clientIp(req);
    const minute = Math.floor(Date.now() / 60000);
    const k = ip + ":" + minute;
    const n = (hits.get(k) || 0) + 1;
    hits.set(k, n);
    if (hits.size > 5000) for (const key of hits.keys()) if (!key.endsWith(":" + minute)) hits.delete(key);
    return n > (opts.rateLimit || 600);
  }

  // ---------------------------------------------------------------- lobby

  function createSeek(b) {
    if (!ADDR.test(b.wallet || "") || !ADDR.test(b.session || "")) throw bad("wallet and session must be addresses");
    const base = Number(b.base);
    const inc = Number(b.inc || 0);
    const mode = Number(b.mode || 0);
    checkTimeControl(base, inc, mode);
    const color = ["white", "black", "random"].includes(b.color) ? b.color : "random";
    const seek = {
      id: randomBytes(8).toString("hex"),
      token: randomBytes(16).toString("hex"),
      wallet: b.wallet,
      session: b.session,
      base,
      inc,
      mode,
      rated: b.rated !== false,
      color,
      gambitId: Math.max(0, Math.floor(Number(b.gambitId || 0))),
      arenaId: Math.max(0, Math.floor(Number(b.arenaId || 0))),
      createdAt: Math.floor(Date.now() / 1000),
    };
    if (seeks.size > 500) throw bad("lobby full", 503);
    seeks.set(seek.id, seek);
    const { token, ...pub } = seek;
    publish("lobby", { type: "seek", seek: pub });
    return seek;
  }

  function acceptSeek(id, b) {
    const seek = seeks.get(id);
    if (!seek) throw bad("seek not found", 404);
    if (!ADDR.test(b.wallet || "") || !ADDR.test(b.session || "")) throw bad("wallet and session must be addresses");
    if (b.wallet.toLowerCase() === seek.wallet.toLowerCase()) throw bad("cannot accept your own seek");
    seeks.delete(id);
    const seekerWhite = seek.color === "white" || (seek.color === "random" && randomBytes(1)[0] < 128);
    const setup = {
      white: seekerWhite ? seek.wallet : b.wallet,
      black: seekerWhite ? b.wallet : seek.wallet,
      whiteSession: seekerWhite ? seek.session : b.session,
      blackSession: seekerWhite ? b.session : seek.session,
      baseSeconds: seek.base,
      incrementSeconds: seek.inc,
      mode: seek.mode,
      rated: seek.rated,
      arenaId: seek.arenaId,
      gambitId: seek.gambitId,
      createdAt: Math.floor(Date.now() / 1000),
      nonce: BigInt("0x" + randomBytes(32).toString("hex")).toString(),
    };
    const room = openRoom(setup);
    publish("lobby", { type: "unseek", id });
    const msg = { type: "paired", setup, gameId: room.gameId };
    pairings.set(id, msg);
    if (pairings.size > 1000) pairings.delete(pairings.keys().next().value);
    publish("seek:" + id, msg);
    return { setup, gameId: room.gameId };
  }

  function openRoom(setup) {
    const session = new GameSession({ setup, chainId: cfg.chainId, arena: cfg.arena, me: null });
    const room = { gameId: session.gameId, setup, session, log: [], createdAt: Date.now(), updatedAt: Date.now(), ended: null };
    games.set(room.gameId, room);
    if (games.size > 2000) {
      const oldest = [...games.values()].sort((a, b) => a.updatedAt - b.updatedAt)[0];
      games.delete(oldest.gameId);
    }
    return room;
  }

  // ---------------------------------------------------------------- game messages

  // ---------------------------------------------------------------- Agent pass

  const passCache = new Map(); // wallet -> { at, pass }
  async function passOfWallet(wallet) {
    const k = wallet.toLowerCase();
    const hit = passCache.get(k);
    if (hit && Date.now() - hit.at < 5000) return hit.pass;
    const pass = passFrom(await leagueReader.passOf(wallet));
    passCache.set(k, { at: Date.now(), pass });
    if (passCache.size > 5000) passCache.delete(passCache.keys().next().value);
    return pass;
  }

  /// Games a wallet's agent is playing right now under its pass: they hold games of the pass, so
  /// an agent never starts more games than its pass can settle and no opponent loses a won result.
  function reservedFor(wallet, except) {
    const w = wallet.toLowerCase();
    let n = 0;
    for (const r of games.values()) {
      if (r === except || r.ended || !r.passSides || Date.now() - r.updatedAt > 86400000) continue;
      for (const side of [0, 1]) if (r.passSides[side] && (side === 0 ? r.setup.white : r.setup.black).toLowerCase() === w) n++;
    }
    return n;
  }

  async function checkSetupSig(room, side, sig) {
    const s = room.session;
    const signer = s.setupSigner(sig);
    const wallet = s.walletOf(side);
    if (P.sameAddress(signer, wallet)) return { agent: null };
    if (!leagueReader) throw bad("this relay cannot read Agent passes: sign the setup with the wallet", 422);
    const pass = await passOfWallet(wallet);
    if (!P.sameAddress(pass.agent, signer)) throw bad("the setup is signed by neither the wallet nor the agent of its pass", 422);
    if (!P.passCovers(pass, signer, s.setup, reservedFor(wallet, room))) {
      throw bad(`the Agent pass does not cover this game (${pass.games} games left, ${reservedFor(wallet, room)} running, ends ${new Date(pass.expiresAt * 1000).toISOString()})`, 422);
    }
    return { agent: pass.agent };
  }

  async function postMessage(gameId, m) {
    const room = games.get(gameId);
    if (!room) throw bad("game not found", 404);
    if (room.log.length >= MAX_LOG) throw bad("this game's message log is full", 429);
    const s = room.session;
    let pass = null;
    if (m.type === "setupSig") {
      const side = Number(m.side);
      if (side !== 0 && side !== 1) throw bad("side must be 0 or 1");
      try {
        pass = await checkSetupSig(room, side, String(m.sig || ""));
      } catch (e) {
        if (e.status) throw e;
        throw bad(`${e.code || "Invalid"}: ${e.message}`, 422);
      }
    }
    let clean;
    try {
      if (m.type === "setupSig") {
        const side = Number(m.side);
        s.addSetupSignature(side, m.sig, pass);
        if (pass.agent) (room.passSides = room.passSides || [false, false])[side] = true;
        clean = { type: "setupSig", side, sig: P.lowS(m.sig) };
      } else if (m.type === "move") {
        if (!s.started) throw bad("both setup signatures are needed first");
        const msg = { type: "move", gameId, ply: Number(m.ply), move: Number(m.move), clock: Number(m.clock), head: m.head, sig: m.sig };
        const mover = s.turn;
        s.receiveMove(msg);
        clean = { ...msg, sig: P.lowS(m.sig) };
        // an offer may ride on the move, signed for the position after it, so it arrives with the move
        if (m.offer) {
          const what = ["draw", "abort"].includes(m.offer.what) ? m.offer.what : null;
          const offer = { what, side: mover, ply: s.plies.length, sig: String(m.offer.sig || "") };
          if (!what || !s.offerIsGenuine(offer)) throw bad("the offer on this move is not signed for the position after it");
          clean.offer = { what, sig: offer.sig };
        }
      } else if (m.type === "result") {
        const msg = { type: "result", gameId, plies: Number(m.plies), head: m.head, result: Number(m.result), reason: Number(m.reason), sig: m.sig };
        let side = null;
        for (const sd of [0, 1]) {
          try {
            s.receiveResult(msg, sd);
            side = sd;
            break;
          } catch (e) {
            if (e.code !== "BadResultSignature") throw e;
          }
        }
        if (side === null) throw bad("result is not signed by a player");
        clean = { ...msg, side };
        if (s.settleable) {
          room.ended = { result: s.result.result, reason: s.result.reason };
          if (autoSettle) setTimeout(() => settleRoom(room).catch(() => {}), opts.autoSettleDelayMs ?? 1500);
        }
      } else if (m.type === "offer") {
        const what = ["draw", "abort", "rematch", "decline"].includes(m.what) ? m.what : null;
        if (!what) throw bad("unknown offer");
        const offer = { type: "offer", gameId, what, side: Number(m.side), ply: Number(m.ply), sig: String(m.sig || "") };
        if (!s.offerIsGenuine(offer)) throw bad("an offer must be signed by that player's session key for the current ply");
        clean = offer;
      } else if (m.type === "chat") {
        const line = { type: "chat", gameId, side: Number(m.side), seq: Number(m.seq), text: String(m.text ?? ""), sig: String(m.sig || "") };
        if (!s.chatIsGenuine(line)) throw bad("a chat line must be clean text signed by that player's session key");
        const c = (room.chat = room.chat || [{ seq: 0, at: 0, n: 0 }, { seq: 0, at: 0, n: 0 }])[line.side];
        if (line.seq <= c.seq) throw bad("chat line out of order");
        if (c.n >= CHAT_PER_SIDE) throw bad("chat limit reached for this game", 429);
        if (Date.now() - c.at < CHAT_GAP_MS) throw bad("one chat line per second", 429);
        Object.assign(c, { seq: line.seq, at: Date.now(), n: c.n + 1 });
        clean = line;
      } else if (m.type === "chain") {
        if (!HEX.test(m.tx || "") || m.tx.length !== 66) throw bad("tx must be a transaction hash");
        clean = { type: "chain", what: String(m.what || "").replace(/[^a-z]/g, "").slice(0, 16), tx: m.tx };
      } else throw bad("unknown message type");
    } catch (e) {
      if (e.status) throw e;
      throw bad(`${e.code || "Invalid"}: ${e.message}`, 422);
    }
    clean.at = Date.now();
    room.log.push(clean);
    room.updatedAt = Date.now();
    publish("game:" + gameId, clean);
    return clean;
  }

  function roomSummary(r) {
    return {
      gameId: r.gameId,
      setup: r.setup,
      plies: r.session.plies.length,
      started: r.session.started,
      fen: chess.toFEN(r.session.position),
      ended: r.ended,
      updatedAt: r.updatedAt,
    };
  }

  // ---------------------------------------------------------------- chain reads

  async function transcriptFromChain(gameId) {
    if (!provider) throw bad("this relay has no chain access", 503);
    const arena = new Contract(cfg.arena, ARENA_ABI, provider);
    const g = await arena.gameOf(gameId);
    if (Number(g.state) !== 3) throw bad("game is not settled on-chain", 404);
    const tTopic = arenaIface.getEvent("GameTranscript").topicHash;
    const mTopic = arenaIface.getEvent("MovePlayed").topicHash;
    const to = Number(g.settledBlock);
    let transcript = null;
    let from = to;
    const moves = [];
    for (let i = 0; i < 40 && transcript === null; i++) {
      from = Math.max(0, to - (i + 1) * 5000 + 1);
      const toB = to - i * 5000;
      const logs = await provider.getLogs({ address: cfg.arena, topics: [[tTopic, mTopic], gameId], fromBlock: from, toBlock: toB });
      for (const l of logs.reverse()) {
        const ev = arenaIface.parseLog(l);
        if (ev.name === "MovePlayed") moves.unshift({ ply: Number(ev.args.ply), move: Number(ev.args.move), clock: Number(ev.args.clockMs) });
        else if (transcript === null) {
          transcript = ev.args.transcript;
          break;
        }
      }
      if (from === 0) break;
    }
    if (transcript === null) throw bad("transcript event not found", 404);
    const base = P.parseTranscript(transcript);
    const tail = moves.filter((m) => m.ply > base.length);
    return [...base, ...tail].map((p) => p.move);
  }

  // ---------------------------------------------------------------- x402 services

  function requirement(req, kind, description) {
    return paymentRequired({
      url: `${req.headers["x-forwarded-proto"] || "http"}://${req.headers.host}${req.url}`,
      description,
      chainId: cfg.chainId,
      payTo,
      amount: prices[kind],
      assets,
    });
  }

  async function serveReview(req, res, gameId) {
    if (!facilitator || !payTo) return json(res, 503, { error: "x402 is not configured on this relay" });
    const pr = requirement(req, "review", "Engine review of one game: evaluation per move, accuracy, mistakes and better moves");
    await withPayment(req, res, {
      pr,
      facilitator,
      precheck: async () => {
        if (!games.has(gameId) && !provider) throw bad("unknown game", 404);
      },
      work: async () => {
        const room = games.get(gameId);
        const moves = room ? room.session.plies.map((p) => p.move) : await transcriptFromChain(gameId);
        return { gameId, ...review(moves, { depth: opts.reviewDepth || 2 }) };
      },
    });
  }

  async function serveSettle(req, res) {
    if (!facilitator || !relayer) return json(res, 503, { error: "settlement relay is not configured" });
    const b = await body(req);
    const data = String(b.calldata || "");
    const pr = requirement(req, "settle", "Relay a finished game's proof to PitArena.settle and pay its gas");
    let gameId = null;
    await withPayment(req, res, {
      pr,
      facilitator,
      settleFirst: true,
      precheck: async () => {
        if (!HEX.test(data) || !data.startsWith(settleSelector)) throw bad("only PitArena.settle calldata can be relayed");
        try {
          gameId = String(await arenaReader.gameIdOf(arenaIface.decodeFunctionData("settle", data)[0].toArray())).toLowerCase();
          await provider.call({ to: cfg.arena, data, from: relayerAddress });
        } catch (e) {
          throw bad("the proof would revert on-chain: " + (e.shortMessage || e.message), 422);
        }
      },
      // one call per game at a time; the proof is checked again right before sending, and a
      // payment is returned when the game was settled by someone else in the meantime
      work: (payer, settlement, chosen) =>
        withGameLock(gameId, async () => {
          const fail = async (msg) => {
            const refund = await refundPayment(payer, settlement, chosen);
            throw Object.assign(bad(msg + (refund ? ". The payment was refunded." : ". The payment was kept: ask the relay operator with its transaction hash."), 409), { refund });
          };
          try {
            await provider.call({ to: cfg.arena, data, from: relayerAddress });
          } catch (e) {
            return fail("the proof no longer settles: " + (e.shortMessage || e.message));
          }
          const tx = await relayer.sendTransaction({ to: cfg.arena, data, value: 0 });
          let rc;
          try {
            rc = await tx.wait();
          } catch {
            return fail(`the settle transaction reverted: ${tx.hash}`);
          }
          return { tx: tx.hash, status: "settled", block: rc.blockNumber };
        }),
    });
  }

  /// Settle a finished game for its players and pay the gas. Anyone may send a finished game's
  /// proof and the contract checks every signature, so this changes nothing but who pays. A game
  /// that a player already settled is skipped.
  async function settleRoom(room) {
    if (room.settledTx || !room.session.settleable) return room.settledTx || null;
    return withGameLock(room.gameId, async () => {
      if (room.settledTx) return room.settledTx;
      const hour = Math.floor(Date.now() / 3600000);
      if (settleBudget.hour !== hour) Object.assign(settleBudget, { hour, n: 0 });
      if (settleBudget.n >= settleBudget.max) return null;
      const state = Number((await arenaReader.gameOf(room.gameId)).state);
      if (state === 3) return null; // settled already
      const data = room.session.settleCalldata();
      try {
        await provider.call({ to: cfg.arena, data, from: relayerAddress });
      } catch {
        return null; // the proof does not settle (yet): a player can still anchor or settle it
      }
      settleBudget.n += 1;
      const tx = await relayer.sendTransaction({ to: cfg.arena, data, value: 0 });
      await tx.wait();
      room.settledTx = tx.hash;
      const m = { type: "chain", what: "settled", tx: tx.hash, at: Date.now() };
      room.log.push(m);
      room.updatedAt = Date.now();
      publish("game:" + room.gameId, m);
      return tx.hash;
    });
  }

  /// Return a payment the relay received but could not serve, when the relay is the payee.
  async function refundPayment(payer, settlement, chosen) {
    if (!settlement || !settlement.success || !chosen || !relayer || !payer) return null;
    if (String(chosen.payTo).toLowerCase() !== String(relayerAddress).toLowerCase()) return null;
    try {
      const token = new Contract(chosen.asset, ["function transfer(address to, uint256 value) returns (bool)"], relayer);
      const tx = await token.transfer(payer, BigInt(chosen.amount));
      await tx.wait();
      return tx.hash;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- dispute relay

  // Sends the calls a player needs once a game is on-chain and pays their gas: moves signed by the
  // player's session key, contests, timeout claims and finalizations. Each call is checked with
  // eth_call first, and a move must carry the player's signature, so the relay never moves for
  // anyone, even when its own key is also a player. resign and claimDraw are never relayed.
  const relayable = new Map(["move", "contest", "claimTimeout", "finalize"].map((n) => [arenaIface.getFunction(n).selector, n]));
  const relayedPerGame = new Map();
  const gameLocks = new Map(); // gameId -> { tail, waiting }: one relayed call per game at a time

  /// Run fn for a game after the previous call for that game was mined, so a repeated or
  /// concurrent request is re-checked against the new state instead of sent twice.
  async function withGameLock(gameId, fn) {
    const lock = gameLocks.get(gameId) || { tail: Promise.resolve(), waiting: 0 };
    if (lock.waiting >= 4) throw bad("too many calls queued for this game", 429);
    lock.waiting += 1;
    gameLocks.set(gameId, lock);
    const prev = lock.tail;
    let release;
    lock.tail = new Promise((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      lock.waiting -= 1;
      release();
      if (lock.waiting === 0) gameLocks.delete(gameId);
    }
  }

  async function relayChainCall(b) {
    if (!relayer || !provider) throw bad("this relay does not send transactions", 503);
    const data = String(b.calldata || "").toLowerCase();
    const name = relayable.get(data.slice(0, 10));
    if (!HEX.test(data) || data.length < 74 || data.length > 2 + 2 * 32768 || !name) {
      throw bad("only move, contest, claimTimeout and finalize can be relayed");
    }
    let args;
    try {
      args = arenaIface.decodeFunctionData(name, data);
    } catch {
      throw bad("calldata does not decode");
    }
    if (name === "move" && args[2] === "0x") throw bad("an on-chain move needs the player's signature");
    const gameId = String(args[0]).toLowerCase();
    const tx = await withGameLock(gameId, async () => {
      const n = relayedPerGame.get(gameId) || 0;
      if (n >= (opts.maxRelayedPerGame || 400)) throw bad("relay limit reached for this game", 429);
      try {
        await provider.call({ to: cfg.arena, data, from: relayerAddress });
      } catch (e) {
        throw bad("the call would revert on-chain: " + (e.shortMessage || e.message), 422);
      }
      relayedPerGame.set(gameId, n + 1);
      if (relayedPerGame.size > 5000) relayedPerGame.delete(relayedPerGame.keys().next().value);
      const sent = await relayer.sendTransaction({ to: cfg.arena, data, value: 0 });
      try {
        await sent.wait();
      } catch {
        throw bad(`the transaction reverted: ${sent.hash}`, 409);
      }
      return sent;
    });
    const room = games.get(gameId);
    if (room) {
      const m = { type: "chain", what: name.toLowerCase(), tx: tx.hash, at: Date.now() };
      room.log.push(m);
      room.updatedAt = Date.now();
      publish("game:" + gameId, m);
    }
    return { tx: tx.hash, call: name, status: "mined" };
  }

  // ---------------------------------------------------------------- static files

  async function serveStatic(req, res, pathname) {
    if (pathname === "/config.js") {
      res.writeHead(200, { "content-type": MIME[".js"], "cache-control": "no-store" });
      const pub = { ...cfg, rpc: "/rpc", relay: "", upstreamRpc: undefined };
      return res.end(`// served by the relay\nwindow.CHESS_CONFIG = ${JSON.stringify(pub)};\n`);
    }
    const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, "");
    let file = resolve(webRoot, rel || "index.html");
    if (!file.startsWith(webRoot + sep) && file !== webRoot) return json(res, 403, { error: "forbidden" });
    try {
      const st = await stat(file);
      if (st.isDirectory()) file = join(file, "index.html");
      if (/[/\\](test|node_modules)[/\\]/.test(file.slice(webRoot.length)) || file.endsWith("package.json")) return json(res, 404, { error: "not found" });
      const data = await readFile(file);
      res.writeHead(200, {
        "content-type": MIME[extname(file)] || "application/octet-stream",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        "cache-control": "no-cache",
      });
      res.end(data);
    } catch {
      json(res, 404, { error: "not found" });
    }
  }

  // ---------------------------------------------------------------- router

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://relay");
      const p = url.pathname;
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
          "access-control-allow-headers": "content-type, payment-signature",
          "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE",
        });
        return res.end();
      }
      if (limited(req)) return json(res, 429, { error: "slow down" });

      if (p === "/api/config") return json(res, 200, { ...cfg, upstreamRpc: undefined, chainRelay: !!relayer, autoSettle, x402: { payTo, assets, prices, facilitator: facilitator ? x.facilitator || "local" : null } });
      if (p === "/api/health") return json(res, 200, { ok: true, games: games.size, seeks: seeks.size });
      if (p === "/api/events" && req.method === "GET") {
        const ch = String(url.searchParams.get("channel") || "lobby");
        if (!/^(lobby|seek:[0-9a-f]{16}|game:0x[0-9a-f]{64})$/.test(ch)) return json(res, 400, { error: "bad channel" });
        return subscribe(req, res, ch);
      }
      if (p === "/api/lobby") return json(res, 200, { seeks: publicSeeks() });
      if (p === "/api/seeks" && req.method === "POST") {
        const s = createSeek(await body(req));
        return json(res, 201, { seek: { ...s, token: undefined }, token: s.token });
      }
      let m;
      if ((m = /^\/api\/seeks\/([0-9a-f]{16})$/.exec(p)) && req.method === "DELETE") {
        const s = seeks.get(m[1]);
        if (!s || s.token !== url.searchParams.get("token")) return json(res, 404, { error: "seek not found" });
        seeks.delete(m[1]);
        publish("lobby", { type: "unseek", id: m[1] });
        return json(res, 200, { ok: true });
      }
      if ((m = /^\/api\/seeks\/([0-9a-f]{16})\/accept$/.exec(p)) && req.method === "POST") return json(res, 200, acceptSeek(m[1], await body(req)));
      if (p === "/api/games" && req.method === "GET") {
        const list = [...games.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 100).map(roomSummary);
        return json(res, 200, { games: list });
      }
      if (p === "/api/games" && req.method === "POST") {
        // a pairing agreed elsewhere (a direct challenge link); the relay only checks the shape
        const b = await body(req);
        const s = b.setup || {};
        if (![s.white, s.black, s.whiteSession, s.blackSession].every((a) => ADDR.test(a || ""))) throw bad("setup addresses");
        checkTimeControl(Number(s.baseSeconds), Number(s.incrementSeconds), Number(s.mode));
        const setup = { ...s, baseSeconds: Number(s.baseSeconds), incrementSeconds: Number(s.incrementSeconds), mode: Number(s.mode), rated: !!s.rated, arenaId: Number(s.arenaId || 0), gambitId: Number(s.gambitId || 0), createdAt: Number(s.createdAt), nonce: String(s.nonce) };
        const gid = P.gameIdOf(setup, cfg.chainId, cfg.arena);
        const room = games.get(gid) || openRoom(setup);
        return json(res, 200, { gameId: room.gameId });
      }
      if ((m = /^\/api\/games\/(0x[0-9a-f]{64})$/.exec(p))) {
        const room = games.get(m[1]);
        if (!room) return json(res, 404, { error: "game not found" });
        return json(res, 200, { ...roomSummary(room), log: room.log });
      }
      if ((m = /^\/api\/games\/(0x[0-9a-f]{64})\/messages$/.exec(p)) && req.method === "POST") return json(res, 201, await postMessage(m[1], await body(req)));
      if (p === "/api/chain" && req.method === "POST") return json(res, 200, await relayChainCall(await body(req, 160 * 1024)));
      if (p === "/rpc" && req.method === "POST") {
        if (!upstreamRpc || upstreamRpc.startsWith("/")) return json(res, 503, { error: "no upstream rpc" });
        const b = await body(req, 256 * 1024);
        const calls = Array.isArray(b) ? b : [b];
        if (calls.length > 20 || calls.some((c) => !READ_METHODS.has(c && c.method))) return json(res, 403, { error: "read-only methods only" });
        const r = await fetch(upstreamRpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b), signal: AbortSignal.timeout(15000) });
        return json(res, r.status, await r.json());
      }
      if ((m = /^\/x402\/review\/(0x[0-9a-f]{64})$/.exec(p)) && req.method === "GET") return await serveReview(req, res, m[1]);
      if (p === "/x402/settle" && req.method === "POST") return await serveSettle(req, res);
      // test chains only: dev wallets for names a tester claims with dev.js --names, so the
      // whole path can be clicked through without a Binance wallet. Never on BNB Chain.
      if (p === "/api/dev" && req.method === "GET") {
        if (Number(cfg.chainId) === 56) return json(res, 404, { error: "not a test chain" });
        return json(res, 200, { chainId: cfg.chainId, names: Object.keys(devWallets || {}) });
      }
      if (p === "/api/dev/execute" && req.method === "POST") {
        if (!devWallets) return json(res, 404, { error: "not a test chain" });
        const b = await body(req);
        const w = devWallets[String(b.name || "").toLowerCase().replace(/\.ai$/, "")];
        if (!w) return json(res, 404, { error: "no dev wallet for that name" });
        const data = String(b.data || "");
        const sel = data.slice(0, 10).toLowerCase();
        if (!P.sameAddress(String(b.to || ""), cfg.league) || ![selector(P.SIG.grantPass), selector(P.SIG.endPass)].includes(sel)) return json(res, 400, { error: "a dev wallet only grants or ends an Agent pass" });
        try {
          const tx = await w.sendTransaction({ to: cfg.league, data });
          await tx.wait();
          return json(res, 200, { tx: tx.hash });
        } catch (e) {
          return json(res, 400, { error: e.shortMessage || e.message });
        }
      }
      // AI agent design: three designs per Agent ID, kept under it
      if (p === "/api/design" && req.method === "GET") return json(res, 200, { open: !!(designer && opts.design && opts.design.apiKey), perAgent: 3 });
      if (p === "/api/design" && req.method === "POST") {
        if (!designer) return json(res, 503, { error: "AI design is not open on this pit" });
        const b = await body(req);
        try {
          return json(res, 200, await designer.design({ name: b.name, prompt: b.prompt, ip: clientIp(req) }));
        } catch (e) {
          return json(res, e.status || 400, { error: e.message });
        }
      }
      if ((m = /^\/api\/design\/(\d{1,78})$/.exec(p)) && req.method === "GET") return json(res, 200, designer ? designer.designsOf(m[1]) : { open: false, perAgent: 3, left: 0, designs: [] });
      // hosted agents: the pit plays for holders who grant their pass to the host's agent key
      if (p === "/api/host" && req.method === "GET") {
        if (!host) return json(res, 404, { error: "this relay hosts no agents" });
        return json(res, 200, { agent: host.address, agents: host.count(), playing: host.playing(), max: opts.host.maxAgents || 60, brain: HOSTED_BRAIN, channels: HOSTED_KINDS });
      }
      if (p === "/api/host/join" && req.method === "POST") {
        if (!host) return json(res, 404, { error: "this relay hosts no agents" });
        const b = await body(req);
        try {
          // by wallet (agentctl host join) or by Agent ID (the join page on the holder's phone)
          const tokenId = b.name ? BigInt(P.keccak256(new TextEncoder().encode(String(b.name).trim().toLowerCase().replace(/\.ai$/, "")))).toString() : b.tokenId;
          return json(res, 200, await host.join({ wallet: b.wallet, tokenId, config: b.config, channels: b.channels, secret: b.secret }));
        } catch (e) {
          return json(res, e.status || 400, { error: e.message });
        }
      }
      if ((m = /^\/api\/host\/agents\/(\d{1,78})$/.exec(p)) && req.method === "GET") return json(res, 200, host ? host.statusOf(m[1]) : { hosted: false });
      if (req.method === "GET") return await serveStatic(req, res, p);
      json(res, 404, { error: "not found" });
    } catch (e) {
      if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : "internal error" });
      if (!e.status) console.error(e);
    }
  });

  let host = null;
  const devWallets = opts.devWallets && Number(cfg.chainId) !== 56 && provider ? Object.fromEntries(Object.entries(opts.devWallets).map(([n, k]) => [n, new NonceManager(new Wallet(k, provider))])) : null;
  // the designer reads the Agent ID contract to check that a name is a real Agent ID
  const agentIdReader = provider && cfg.agentId ? new Contract(cfg.agentId, ["function ownerOf(uint256) view returns (address)"], provider) : null;
  const designer = opts.design
    ? createDesigner({
        chainId: cfg.chainId,
        ...opts.design,
        stateDir: opts.design.stateDir || join(homedir(), ".asura-pit", "designs"),
        ownerOf: opts.design.ownerOf || (async (id) => (agentIdReader ? await agentIdReader.ownerOf(BigInt(id)).catch(() => null) : null)),
        log: opts.design.log || ((...m) => console.log("[design]", ...m)),
      })
    : null;
  return {
    server,
    games,
    seeks,
    get host() {
      return host;
    },
    listen: (port = 8787, bind = "127.0.0.1") =>
      new Promise((r) =>
        server.listen(port, bind, () => {
          const at = server.address().port;
          // the hosted agents play through this relay like any other agent
          if (opts.host && opts.host.agentKey && provider) {
            host = createHost({
              relayUrl: `http://127.0.0.1:${at}`,
              relayHeaders: { "x-pit-host": hostToken },
              cfg: { ...cfg, autoSettle },
              provider,
              agentKey: opts.host.agentKey,
              stateDir: opts.host.stateDir || join(homedir(), ".asura-pit", "host"),
              maxAgents: opts.host.maxAgents,
              maxGames: opts.host.maxGames,
              workers: opts.host.workers,
              watchMs: opts.host.watchMs,
              allowLocalChannels: opts.host.allowLocalChannels === true,
              site: opts.host.site,
              log: opts.host.log || ((...m) => console.log("[host]", ...m)),
              gameLog: opts.host.gameLog,
            });
          }
          r(at);
        }),
      ),
    close: () =>
      new Promise((r) => {
        const done = host ? host.stop() : Promise.resolve();
        for (const set of subs.values()) for (const res of set) res.end();
        server.close(() => done.then(() => r(), () => r()));
      }),
  };
}

// ---------------------------------------------------------------- CLI

function arg(name, def) {
  const i = process.argv.indexOf("--" + name);
  return i > 0 ? process.argv[i + 1] : def;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = arg("config", join(HERE, "..", "contracts", "deployed.json"));
  const config = JSON.parse(readFileSync(file, "utf8"));
  const relay = createRelay({
    config,
    relayerKey: process.env.RELAYER_KEY,
    trustProxy: process.env.TRUST_PROXY === "1",
    design: process.env.DESIGN_API_KEY || process.env.GMI_API_KEY
      ? {
          apiKey: process.env.DESIGN_API_KEY || process.env.GMI_API_KEY,
          baseUrl: process.env.DESIGN_BASE_URL,
          model: process.env.DESIGN_MODEL,
          stateDir: process.env.DESIGN_STATE,
          dailyCap: process.env.DESIGN_DAILY_CAP ? Number(process.env.DESIGN_DAILY_CAP) : undefined,
        }
      : null,
    host: process.env.HOST_AGENT_KEY
      ? {
          agentKey: process.env.HOST_AGENT_KEY,
          stateDir: process.env.HOST_STATE,
          site: process.env.SITE_URL,
          maxAgents: Number(process.env.HOST_MAX_AGENTS || 60),
          maxGames: process.env.HOST_MAX_GAMES ? Number(process.env.HOST_MAX_GAMES) : undefined,
          workers: process.env.HOST_WORKERS ? Number(process.env.HOST_WORKERS) : undefined,
        }
      : null,
    x402: {
      payTo: process.env.X402_PAY_TO,
      facilitator: process.env.X402_FACILITATOR || "local",
      b402Base: process.env.B402_BASE,
      b402Auth: process.env.B402_CLIENT_ID ? { clientId: process.env.B402_CLIENT_ID, apiKey: process.env.B402_API_KEY, pemPath: process.env.B402_PEM } : null,
      assets: config.x402Assets,
    },
  });
  const port = await relay.listen(Number(arg("port", 8787)), arg("host", "127.0.0.1"));
  console.log(`relay listening on http://127.0.0.1:${port} (chain ${config.chainId}, arena ${config.arena})`);
}
