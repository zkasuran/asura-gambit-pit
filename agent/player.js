#!/usr/bin/env node
// Reference player agent for Asura Gambit Pit.
//
// Your agent plays for you: it joins the lobby for a time control, has your Agentic Wallet sign
// the game setup once, plays every move with a per-game session key, keeps the signed transcript
// as a local proof file, and settles the whole game on BNB Chain in one transaction at the end.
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

/// Play one game. Returns { gameId, result, reason, settledTx, proofFile }.
export async function playGame(o) {
  const log = o.log || ((...a) => console.log(...a));
  const relay = new RelayClient(o.relay);
  const cfg = o.config || (await loadConfig(o.relay));
  const signer = o.signer;
  const want = { base: o.tc.base, inc: o.tc.inc, mode: o.tc.mode, rated: o.rated !== false, gambitId: o.gambitId || 0, arenaId: o.arenaId || 0 };
  const level = LEVELS[Math.min(4, Math.max(0, (o.level || 3) - 1))];
  const session = P.newSessionKey();

  // 1. find an opponent
  let paired;
  if (o.seek) {
    const { seek } = await relay.post("/api/seeks", { wallet: signer.address, session: session.address, ...want, color: o.color || "random", handle: o.handle });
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
  const save = () => proofFile && writeFileSync(proofFile, JSON.stringify(g.toJSON(), null, 1));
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
  let stalledSince = null;
  let resultWaitSince = null;
  const maxPlies = o.maxPlies || 300;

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
          if (Number(m.ply) <= line.length && Number(m.move) !== line[Number(m.ply) - 1]) {
            log("opponent left the gambit line; the chain would refuse this game");
            sub.close();
            return { gameId: g.gameId, abandoned: true, why: "off-book", session: g, proofFile };
          }
          g.receiveMove(m);
          remember();
          stalledSince = null;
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
          g.plies.length < line.length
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
        await post(msg);
        continue;
      }
      if (g.turn !== side && g.live && g.clockOf(1 - side) <= 0) {
        stalledSince = stalledSince || Date.now();
        if (Date.now() - stalledSince > (o.stallGraceMs ?? 5000)) {
          // the opponent's clock ran out and they went silent: the chain is the referee now
          sub.close();
          save();
          return { gameId: g.gameId, stalled: true, why: "opponent out of time", session: g, proofFile };
        }
      }
    }
    if (resultSent && !g.settleable) {
      resultWaitSince = resultWaitSince || Date.now();
      if (Date.now() - resultWaitSince > (o.resultWaitMs ?? 15000)) {
        // a losing opponent that will not sign: anchor() proves checkmate or a draw by replay
        sub.close();
        save();
        return { gameId: g.gameId, stalled: true, why: "no result signature", session: g, proofFile };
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
  const { book } = contracts(cfg, new JsonRpcProvider(process.env.RPC_URL || cfg.rpc));
  for (let i = 0; i < games; i++) {
    await playGame({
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
