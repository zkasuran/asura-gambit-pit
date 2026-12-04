#!/usr/bin/env node
// Reference player agent for Asura Gambit Pit.
//
// Your agent plays for you: it joins the lobby for a time control, has your Agentic Wallet sign
// the game setup once, plays every move with a per-game session key, keeps the signed transcript
// as a local proof file, and settles the whole game on BNB Chain in one transaction at the end.
// If the opponent puts the game on-chain (anchor), the agent follows it there: it contests a
// dishonest anchor, plays on with session-key-signed moves that the relay sends, claims a timeout
// when the opponent's on-chain clock runs out and finalizes the result.
//
//   node player.js --relay https://<relay> --wallet <your Agentic Wallet> --tc 3+2 [--seek]
//                  [--style solid|sharp|gambit] [--level 1-5] [--casual] [--gambit <id>]
//                  [--arena <id>] [--settle direct|relay|print] [--proofs ./proofs]
//
// Signing: with --signer baw (default) every signature and transaction is previewed by the
// Agentic Wallet and needs your explicit "yes". --signer key with AGENT_KEY is for local test
// chains only.
import { mkdirSync, writeFileSync } from "node:fs";
import { JsonRpcProvider } from "ethers";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GameSession } from "../web/lib/session.js";
import * as P from "../web/lib/protocol.js";
import * as chess from "../web/lib/chess.js";
import * as D from "../web/lib/dispute.js";
import { bestMove, LEVELS } from "../web/lib/engine.js";
import { RelayClient } from "./lib/relayClient.js";
import { BawSigner, KeySigner, contracts, loadConfig } from "./lib/chain.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function thinkBudget(session, level, cap) {
  if (cap) return cap;
  if (!session.live) return level.timeMs;
  const left = session.clockOf(session.me);
  const inc = Number(session.setup.incrementSeconds) * 1000;
  return Math.max(30, Math.min(level.timeMs, left / 30 + inc * 0.7));
}

function matches(seek, want, me) {
  return (
    seek.wallet.toLowerCase() !== me.toLowerCase() &&
    seek.base === want.base &&
    seek.inc === want.inc &&
    seek.mode === want.mode &&
    seek.rated === want.rated &&
    seek.gambitId === want.gambitId &&
    seek.arenaId === want.arenaId
  );
}

/// Play one game. Returns { gameId, result, reason, settledTx, proofFile }, with onChain: true when
/// the game ended on-chain after an anchor.
export async function playGame(o) {
  const cfg = o.config || (await loadConfig(o.relay));
  // the chain is read while the opponent is silent, to notice when they anchor the game
  const own = !o.provider && /^https?:\/\//.test(String(cfg.rpc || "")) ? new JsonRpcProvider(cfg.rpc, undefined, { pollingInterval: 500 }) : null;
  try {
    return await runGame({ ...o, config: cfg, provider: o.provider || own });
  } finally {
    if (own) own.destroy();
  }
}

async function runGame(o) {
  const log = o.log || ((...a) => console.log(...a));
  const relay = new RelayClient(o.relay);
  const cfg = o.config;
  const reader = o.provider && cfg.arena ? contracts(cfg, o.provider).arena : null;
  const signer = o.signer;
  const want = { base: o.tc.base, inc: o.tc.inc, mode: o.tc.mode, rated: o.rated !== false, gambitId: o.gambitId || 0, arenaId: o.arenaId || 0 };
  const level = LEVELS[Math.min(4, Math.max(0, (o.level || 3) - 1))];
  const session = P.newSessionKey();

  // 1. find an opponent
  let paired;
  if (o.seek) {
    const { seek } = await relay.post("/api/seeks", { wallet: signer.address, session: session.address, ...want, color: o.color || "random" });
    log(`seeking ${o.tc.label || o.tc.base + "+" + o.tc.inc} as ${seek.id}`);
    paired = await new Promise((res) => {
      const sub = relay.subscribe("seek:" + seek.id, (m) => {
        if (m.type === "paired") {
          sub.close();
          res(m);
        }
      });
    });
  } else {
    const deadline = Date.now() + (o.waitMs || 120000);
    for (;;) {
      const { seeks } = await relay.get("/api/lobby");
      const s = seeks.find((x) => matches(x, want, signer.address));
      if (s) {
        paired = await relay.post(`/api/seeks/${s.id}/accept`, { wallet: signer.address, session: session.address });
        break;
      }
      if (Date.now() > deadline) throw new Error("no matching seek in the lobby");
      await sleep(500);
    }
  }

  // 2. check the setup the relay proposes before signing anything
  const setup = paired.setup;
  const side = setup.white.toLowerCase() === signer.address.toLowerCase() ? 0 : 1;
  const mySession = side === 0 ? setup.whiteSession : setup.blackSession;
  if (!P.sameAddress(mySession, session.address)) throw new Error("relay paired a different session key");
  if (!P.sameAddress(side === 0 ? setup.white : setup.black, signer.address)) throw new Error("relay paired a different wallet");
  if (setup.baseSeconds !== want.base || setup.incrementSeconds !== want.inc || setup.mode !== want.mode) throw new Error("relay changed the time control");
  if (setup.rated !== want.rated || setup.gambitId !== want.gambitId || setup.arenaId !== want.arenaId) throw new Error("relay changed the game terms");
  if (Math.abs(setup.createdAt - Math.floor(Date.now() / 1000)) > 300) throw new Error("setup time is off");

  const g = new GameSession({ setup, chainId: cfg.chainId, arena: cfg.arena, me: side, sessionKey: session });
  if (g.gameId !== paired.gameId) throw new Error("relay game id does not match the setup");
  const proofsDir = o.proofsDir ? resolve(o.proofsDir) : null;
  if (proofsDir) mkdirSync(proofsDir, { recursive: true });
  const proofFile = proofsDir ? join(proofsDir, `${g.gameId}.json`) : null;
  // the proof file holds what settles or anchors the game, never the session key
  const save = () => proofFile && writeFileSync(proofFile, JSON.stringify(g.proof(), null, 1));
  log(`game ${g.gameId.slice(0, 10)} as ${side === 0 ? "white" : "black"}`);

  // 3. subscribe and sign the setup once with the wallet
  const inbox = [];
  let wake = null;
  const sub = relay.subscribe("game:" + g.gameId, (m) => {
    inbox.push(m);
    if (wake) wake();
  });
  const post = (m) => relay.post(`/api/games/${g.gameId}/messages`, m);
  const sig = await signer.signSetup(setup, cfg.chainId, cfg.arena);
  g.addSetupSignature(side, sig);
  await post({ type: "setupSig", side, sig });
  save();

  // thematic games must open with the gambit line, which the chain checks at settlement
  const line = setup.gambitId ? o.gambitLine || chess.unpackMoves((await o.readGambit(setup.gambitId)).line) : [];

  const history = new Map();
  const remember = () => {
    const k = chess.positionKey(g.position);
    history.set(k, (history.get(k) || 0) + 1);
  };
  remember();
  let resultSent = false;
  let offBook = false; // the opponent left the gambit line: the game goes on without gambit credit
  let stalledSince = null;
  let resultWaitSince = null;
  let lastProgress = Date.now();
  let lastChainCheck = 0;
  const chainCheckMs = o.chainCheckMs ?? (g.live ? 2000 : 30000);
  const maxPlies = o.maxPlies || 300;
  const onChain = () => {
    sub.close();
    save();
    return followOnChain({ o, g, side, cfg, reader, relay, signer, level, history, log, proofFile, save });
  };
  /// Put the game on-chain from the wallet, then follow it there: the chain replays the moves and
  /// starts the silent side's clock, then the agent claims the timeout and finalizes.
  const anchorAndFollow = async (why) => {
    sub.close();
    save();
    if (o.anchorOnStall === false || !reader) return { gameId: g.gameId, stalled: true, why, session: g, proofFile };
    const data = g.anchorCalldata();
    try {
      log(`${why}: putting the game on BNB Chain`);
      await signer.send(cfg.arena, data);
    } catch (e) {
      log(`could not anchor (${e.message}). Anchor it from your Agentic Wallet:`);
      log(P.bawContractCallCommand(cfg.chainId, signer.address, cfg.arena, data));
      return { gameId: g.gameId, stalled: true, why, session: g, proofFile };
    }
    return followOnChain({ o, g, side, cfg, reader, relay, signer, level, history, log, proofFile, save });
  };

  const finishWith = async (result, reason) => {
    if (resultSent) return;
    resultSent = true;
    const msg = await g.signResult(result, reason);
    await post(msg);
    save();
  };

  // 4. the game loop
  for (;;) {
    while (inbox.length) {
      const m = inbox.shift();
      // keep every signed head the opponent sends, accepted or not: it is contest evidence
      if (m.type === "move" && m.head && m.sig && g.turn !== side) g.rememberHead(m.ply, m.head, m.sig);
      try {
        if (m.type === "setupSig" && m.side !== side) g.addSetupSignature(m.side, m.sig);
        else if (m.type === "move" && Number(m.ply) === g.plies.length + 1) {
          if (g.turn === side) continue; // our own echo arrives after we appended it
          if (!offBook && Number(m.ply) <= line.length && Number(m.move) !== line[Number(m.ply) - 1]) {
            offBook = true;
            log("opponent left the gambit line: the game goes on without gambit credit");
          }
          g.receiveMove(m);
          remember();
          stalledSince = null;
          lastProgress = Date.now();
        } else if (m.type === "result" && m.side !== side) g.receiveResult(m, m.side);
      } catch (e) {
        log(`refused a message: ${e.code || e.message}`);
      }
    }
    save();
    if (g.started) g.start();
    const st = g.status(true);
    if (g.settleable) break; // both signed, or the loser conceded
    if (g.started && !resultSent) {
      if (st.over) {
        // honest software signs the verdict, win or lose
        await finishWith(st.result, st.reason);
        continue;
      }
      if (g.plies.length >= maxPlies) {
        await finishWith(chess.RESULT.DRAW, chess.REASON.AGREEMENT);
        continue;
      }
      if (g.live && g.clockOf(side) <= 0) {
        await finishWith(side === 0 ? chess.RESULT.BLACK_WINS : chess.RESULT.WHITE_WINS, chess.REASON.TIMEOUT);
        continue;
      }
      if (g.turn === side && o.disconnectAfterPly && g.plies.length >= o.disconnectAfterPly) {
        // test hook: behave like an agent that crashed or walked away
        sub.close();
        save();
        return { gameId: g.gameId, disconnected: true, session: g, proofFile };
      }
      if (g.turn === side) {
        const budget = thinkBudget(g, level, o.thinkMs);
        const choice =
          !offBook && g.plies.length < line.length
            ? line[g.plies.length]
            : bestMove(g.position, { depth: level.depth, timeMs: budget, noise: level.noise, style: o.style || "solid", history }).move;
        let msg;
        try {
          msg = await g.makeMove(choice);
        } catch (e) {
          if (e.code !== "Flagged") throw e;
          await finishWith(side === 0 ? chess.RESULT.BLACK_WINS : chess.RESULT.WHITE_WINS, chess.REASON.TIMEOUT);
          continue;
        }
        remember();
        lastProgress = Date.now();
        await post(msg);
        continue;
      }
      if (g.turn !== side && g.live && g.clockOf(1 - side) <= 0) {
        stalledSince = stalledSince || Date.now();
        if (Date.now() - stalledSince > (o.stallGraceMs ?? 5000)) {
          // the opponent's clock ran out and they went silent: the chain is the referee now
          return anchorAndFollow("opponent out of time");
        }
      }
    }
    // a silent opponent may have put the game on-chain, where our clock runs: look, and follow it
    if (reader && g.started && Date.now() - lastProgress > chainCheckMs && Date.now() - lastChainCheck > chainCheckMs) {
      lastChainCheck = Date.now();
      try {
        if (Number((await reader.gameOf(g.gameId)).state) !== D.STATE.NONE) return await onChain();
      } catch (e) {
        log(`chain check failed: ${e.shortMessage || e.message}`);
      }
    }
    if (resultSent && !g.settleable) {
      resultWaitSince = resultWaitSince || Date.now();
      if (Date.now() - resultWaitSince > (o.resultWaitMs ?? 15000)) {
        // a losing opponent that will not sign: anchor() proves checkmate or a draw by replay
        return anchorAndFollow("no result signature");
      }
    }
    await new Promise((r) => {
      wake = r;
      setTimeout(r, 100);
    });
    wake = null;
  }
  sub.close();
  save();

  // 5. settle the whole game on-chain in one transaction
  const r = g.result;
  const iWon = (r.result === chess.RESULT.WHITE_WINS && side === 0) || (r.result === chess.RESULT.BLACK_WINS && side === 1);
  const settler = r.result === chess.RESULT.DRAW ? side === 0 : iWon;
  let settledTx = null;
  if (settler) {
    const data = g.settleCalldata();
    if (o.settle === "direct") {
      const sent = await signer.send(cfg.arena, data);
      settledTx = sent.hash;
      await post({ type: "chain", what: "settled", tx: settledTx }).catch(() => {});
    } else if (o.settle === "relay" && o.payRelay) {
      settledTx = await o.payRelay(data);
    } else {
      log("Proof ready. Settle it from your Agentic Wallet:");
      log(P.bawContractCallCommand(cfg.chainId, signer.address, cfg.arena, data));
    }
  }
  log(`game over: ${["", "1-0", "0-1", "1/2-1/2", "aborted"][r.result]} by ${chess.REASON_TEXT[r.reason]}${settledTx ? `, settled ${settledTx}` : ""}`);
  return { gameId: g.gameId, result: r.result, reason: r.reason, settledTx, proofFile, session: g };
}

// ---------------------------------------------------------------- on-chain play after an anchor

async function chainNow(provider) {
  return (await provider.getBlock("latest")).timestamp;
}

/// The transcript the anchoring player put on-chain: the local proof when it matches, otherwise
/// the GameTranscript event, read backwards from the latest block.
async function anchoredTranscript(reader, provider, g, chain) {
  const local = D.localAnchoredTranscript(g, chain);
  if (local !== null) return local;
  const latest = await provider.getBlockNumber();
  for (let hi = latest, i = 0; hi >= 0 && i < 400; hi -= 5000, i++) {
    const logs = await reader.queryFilter(reader.filters.GameTranscript(g.gameId), Math.max(0, hi - 4999), hi);
    for (const l of logs.reverse()) {
      const t = l.args.transcript;
      const plies = P.parseTranscript(t);
      if (plies.length === chain.anchoredPlies && P.headChain(g.gameId, plies)[plies.length] === chain.anchoredHead) return t;
    }
  }
  throw new Error("anchored transcript not found on-chain");
}

/// Follow a game the chain now referees until it is settled there. Calls go through the relay's
/// dispute service (it pays the gas). Without one they go from the wallet, which asks the user.
async function followOnChain({ o, g, side, cfg, reader, relay, signer, level, history, log, proofFile, save }) {
  const provider = o.provider;
  const send = async (calldata, direct = calldata) => {
    if (o.chainRelay !== false) {
      try {
        return (await relay.post("/api/chain", { calldata })).tx;
      } catch (e) {
        // fall back to the wallet only when the relay cannot send (none, an older relay, offline)
        if (e.status && e.status !== 503 && e.status !== 404) throw e;
      }
    }
    return (await signer.send(cfg.arena, direct)).hash;
  };
  const deadline = Date.now() + (o.chainTimeoutMs ?? 12 * 3600 * 1000);
  const poll = o.chainPollMs ?? (g.live ? 1000 : 30000);
  let anchored; // the anchored transcript, null when it could not be read (then no contest)
  let noContest = false; // set once the chain refused our contest: play on instead
  let told = false;
  for (;;) {
    const chain = D.gameFromChain(await reader.gameOf(g.gameId));
    if (chain.state === D.STATE.SETTLED) {
      save();
      log(`game over on-chain: ${["", "1-0", "0-1", "1/2-1/2", "aborted"][chain.result]} by ${chess.REASON_TEXT[chain.reason]}`);
      return { gameId: g.gameId, result: chain.result, reason: chain.reason, settledTx: null, onChain: true, proofFile, session: g };
    }
    if (!told) {
      told = true;
      log(`the game is on-chain (anchored by ${chain.anchorer === side + 1 ? "us" : "the opponent"} at ply ${chain.anchoredPlies}); following it there`);
    }
    if (anchored === undefined) anchored = await anchoredTranscript(reader, provider, g, chain).catch(() => null);
    const now = await chainNow(provider);
    const conflict = anchored && !noContest && chain.anchorer === 2 - side ? D.findConflict(g, anchored, 1 - side) : null;
    const step = D.plan(chain, side, now, conflict);
    try {
      if (step.kind === "contest") {
        log(`the opponent anchored a position that conflicts with their own signature at ply ${step.ply}: contesting`);
        await send(P.contestCalldata(g.gameId, anchored, step.ply, step.head, step.sig));
        continue;
      }
      if (step.kind === "move") {
        const pos = D.positionOf(chain);
        const budget = o.thinkMs || Math.max(30, Math.min(level.timeMs, step.leftMs / 30));
        const choice = bestMove(pos, { depth: level.depth, timeMs: budget, noise: level.noise, style: o.style || "solid", history }).move;
        const sig = await g.signOnChainMove(chain.plies + 1, choice);
        await send(P.moveCalldata(g.gameId, choice, sig), P.moveCalldata(g.gameId, choice));
        const k = chess.positionKey(chess.tryMove(pos, choice).pos);
        history.set(k, (history.get(k) || 0) + 1);
        continue;
      }
      if (step.kind === "claimTimeout") {
        await send(P.claimTimeoutCalldata(g.gameId));
        continue;
      }
      if (step.kind === "finalize") {
        await send(P.finalizeCalldata(g.gameId));
        continue;
      }
    } catch (e) {
      // the state moved under us (an opponent's move or a claim landed first): read it again
      log(`on-chain ${step.kind} refused: ${e.shortMessage || e.message}`);
      if (step.kind === "contest") noContest = true;
    }
    if (Date.now() > deadline) {
      save();
      return { gameId: g.gameId, onChain: true, pending: true, state: chain.state, proofFile, session: g };
    }
    await sleep(poll);
  }
}

// ---------------------------------------------------------------- CLI

function arg(name, def) {
  const i = process.argv.indexOf("--" + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const relayUrl = arg("relay", "http://127.0.0.1:8787");
  const cfg = await loadConfig(relayUrl);
  const tc = P.timeControlOf(String(arg("tc", "3+2")));
  if (!tc) throw new Error("unknown --tc, use one of " + P.TIME_CONTROLS.map((t) => t.id).join(" "));
  const kind = arg("signer", "baw");
  let signer;
  if (kind === "key") {
    if (!process.env.AGENT_KEY) throw new Error("set AGENT_KEY (local test chains only)");
    if (Number(cfg.chainId) === 56) throw new Error("--signer key is for test chains. Use --signer baw on BNB Chain.");
    signer = new KeySigner(process.env.AGENT_KEY, process.env.RPC_URL || cfg.rpc);
  } else {
    const wallet = arg("wallet");
    if (!wallet || wallet === true) throw new Error("--wallet <your Agentic Wallet address> is required");
    signer = new BawSigner(wallet, cfg.chainId);
  }
  const games = Number(arg("games", 1));
  const provider = new JsonRpcProvider(process.env.RPC_URL || cfg.rpc);
  const { book } = contracts(cfg, provider);
  for (let i = 0; i < games; i++) {
    await playGame({
      provider,
      readGambit: (gid) => book.gambitOf(gid),
      relay: relayUrl,
      config: cfg,
      signer,
      tc,
      seek: !!arg("seek", false),
      rated: !arg("casual", false),
      style: arg("style", "solid"),
      level: Number(arg("level", 3)),
      gambitId: Number(arg("gambit", 0)),
      arenaId: Number(arg("arena", 0)),
      settle: arg("settle", kind === "key" ? "direct" : "print"),
      proofsDir: arg("proofs", "./proofs"),
    });
  }
  process.exit(0);
}
