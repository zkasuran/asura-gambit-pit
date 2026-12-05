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
//   node player.js --relay https://<relay> --wallet <your Agentic Wallet> --config agent.json
//   node player.js --relay https://<relay> --wallet <your Agentic Wallet> --tc 3+2 [--seek]
//                  [--style solid|sharp|gambit] [--level 1-5] [--casual] [--gambit <id>]
//                  [--arena <id>] [--settle direct|relay|print] [--proofs ./proofs]
//
// The agent config (made in the Agent studio or with agentctl.js) sets the brain (built-in search,
// a UCI engine or a chat model), the style weights, opening moves, draw and resign policies, chat
// lines and what to play. Flags given on the command line override it.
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
import { bestMove, LEVELS, STYLES } from "../web/lib/engine.js";
import { createBrain } from "./lib/brain.js";
import { readFileSync } from "node:fs";
import * as AC from "../web/lib/agentconfig.js";
import { RelayClient } from "./lib/relayClient.js";
import { describeChannel, defaultNotifyFile, loadChannels } from "./lib/notify.js";
import { runAgent } from "./lib/runner.js";
import { homedir } from "node:os";
import { BawSigner, KeySigner, PassSigner, bawWalletAddress, contracts, loadConfig, passFrom } from "./lib/chain.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function thinkBudget(session, level, cap) {
  if (cap) return cap;
  if (!session.live) return level.timeMs;
  const left = session.clockOf(session.me);
  const inc = Number(session.setup.incrementSeconds) * 1000;
  return Math.max(30, Math.min(level.timeMs, left / 30 + inc * 0.7));
}

/// The agent config the game runs with: `o.agent` (from --config) or one built from the plain
/// options (level, style), so both paths go through the same brain.
function agentOf(o) {
  if (o.agent) return o.agent;
  const level = LEVELS[Math.min(4, Math.max(0, (o.level || 3) - 1))];
  return {
    name: "",
    brain: { kind: "builtin", depth: level.depth, timeMs: level.timeMs, noise: level.noise },
    style: typeof o.style === "object" ? o.style : STYLES[o.style || "solid"] || STYLES.solid,
    openings: { white: [], black: [] },
    draws: { accept: "never", offerAtPly: 0 },
    resign: { enabled: false },
    chat: { enabled: false },
  };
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
  const relay = new RelayClient(o.relay, { headers: o.relayHeaders });
  const cfg = o.config;
  const reader = o.provider && cfg.arena ? contracts(cfg, o.provider).arena : null;
  const signer = o.signer;
  let want = { base: o.tc.base, inc: o.tc.inc, mode: o.tc.mode, rated: o.rated !== false, gambitId: o.gambitId || 0, arenaId: o.arenaId || 0 };
  // seeks the agent may take besides its own time control: the other ones its plan and pass allow
  const takeable = [want, ...(o.alsoTake || []).filter((tc) => tc.base !== want.base || tc.inc !== want.inc || tc.mode !== want.mode).map((tc) => ({ ...want, base: tc.base, inc: tc.inc, mode: tc.mode }))];
  const termsOf = (s) => takeable.find((w) => matches(s, w, signer.address));
  const agent = agentOf(o);
  // a model brain gets the time a model call takes (llm.timeoutMs, capped by the clock), not the
  // built-in search's time per move: 0.7 s by default, too short for any model to answer
  const modelMs = agent.brain.kind === "llm" ? (agent.brain.llm && agent.brain.llm.timeoutMs) || 20000 : 0;
  const level = { depth: agent.brain.depth, timeMs: modelMs || agent.brain.timeMs, noise: agent.brain.noise };
  const brain = o.brain || createBrain(agent, { log });
  const session = P.newSessionKey();

  // 1. find an opponent
  let paired;
  if (o.seek) {
    // An agent that seeks also takes a matching seek it finds. Of two agents seeking at once, the
    // one with the later seek id takes the other's, so two agents never wait on each other.
    const findOther = async (mine) => {
      const { seeks } = await relay.get("/api/lobby");
      return seeks.find((x) => termsOf(x) && (!mine || x.id < mine.id));
    };
    const take = async (s) => {
      try {
        const got = await relay.post(`/api/seeks/${s.id}/accept`, { wallet: signer.address, session: session.address });
        want = termsOf(s); // the game is played at the taken seek's time control
        return got;
      } catch {
        return null; // someone else took it first
      }
    };
    if (o.signal && o.signal.aborted) return { noOpponent: true };
    const first = o.color ? null : await findOther(null).catch(() => null);
    if (first) paired = await take(first);
    while (!paired) {
      const { seek, token } = await relay.post("/api/seeks", { wallet: signer.address, session: session.address, ...want, color: o.color || "random" });
      log(`seeking ${o.tc.label || o.tc.base + "+" + o.tc.inc} as ${seek.id}`);
      const got = await new Promise((res) => {
        let done = false;
        const finish = (v) => {
          if (done) return;
          done = true;
          clearInterval(scan);
          if (giveUp) clearTimeout(giveUp);
          sub.close();
          res(v);
        };
        const sub = relay.subscribe("seek:" + seek.id, (m) => m.type === "paired" && finish({ paired: m }));
        const scan = setInterval(async () => {
          if (o.color) return; // a seek for a fixed colour waits for its taker
          const other = await findOther(seek).catch(() => null);
          if (other) finish({ other });
        }, o.lobbyScanMs || 3000);
        const giveUp = o.seekTimeoutMs ? setTimeout(() => finish({ timeout: true }), o.seekTimeoutMs) : null;
        // a host that stops or restarts an agent ends its seek, never a game in progress
        if (o.signal) {
          if (o.signal.aborted) finish({ timeout: true });
          else o.signal.addEventListener("abort", () => finish({ timeout: true }), { once: true });
        }
      });
      if (got.paired) paired = got.paired;
      else {
        const gone = await relay.del(`/api/seeks/${seek.id}?token=${token}`).then(() => false, () => true);
        // our seek was taken in that same moment: its pairing stands
        if (gone) paired = await relay.waitPairing(seek.id, 10000);
        else if (got.timeout) return { noOpponent: true };
        else paired = await take(got.other);
      }
    }
  } else {
    const deadline = Date.now() + (o.waitMs || 120000);
    for (;;) {
      const { seeks } = await relay.get("/api/lobby");
      const s = seeks.find((x) => termsOf(x));
      if (s) {
        paired = await relay.post(`/api/seeks/${s.id}/accept`, { wallet: signer.address, session: session.address });
        want = termsOf(s);
        break;
      }
      if (Date.now() > deadline) {
        if (o.noOpponentOk) return { noOpponent: true };
        throw new Error("no matching seek in the lobby");
      }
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
  if (o.onPaired) o.onPaired(setup);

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
  // the opponent signed with its wallet, or with the agent of its Agent pass: then the pass must
  // cover this game, or the game could never settle
  const league = o.provider && cfg.league ? contracts(cfg, o.provider).league : null;
  const acceptSetup = async (m) => {
    const who = g.setupSigner(m.sig);
    if (P.sameAddress(who, g.walletOf(m.side))) return g.addSetupSignature(m.side, m.sig);
    if (!league) throw new Error("the opponent signed with an agent key and this agent cannot read its pass");
    const pass = passFrom(await league.passOf(g.walletOf(m.side)));
    if (!P.passCovers(pass, who, g.setup)) throw new Error("the opponent's Agent pass does not cover this game");
    g.addSetupSignature(m.side, m.sig, { agent: pass.agent });
  };
  const sig = await signer.signSetup(setup, cfg.chainId, cfg.arena);
  // an agent on a pass signs with its own key, in the holder's name
  g.addSetupSignature(side, sig, signer.kind === "pass" ? { agent: signer.agentAddress } : {});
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
  let greeted = false;
  let myOfferPly = null; // the ply at which we offered a draw
  let offered = false;
  let lastChat = 0;
  const chat = async (line) => {
    // the agent's own chat lines from its config, signed by the session key, one a second at most
    const text = agent.chat && agent.chat.enabled ? P.cleanChat(line || "") : "";
    if (!text) return;
    const wait = 1100 - (Date.now() - lastChat);
    if (wait > 0) await sleep(wait); // the relay takes one line a second per player
    lastChat = Date.now();
    try {
      await post(await g.signChat(text));
    } catch (e) {
      log(`chat not sent: ${e.message}`);
    }
  };
  // the draw policy from the config: never, even (accept when the position is about level) or always
  const answerOffer = async (ply) => {
    const policy = (agent.draws && agent.draws.accept) || "never";
    const take = policy === "always" || (policy === "even" && Math.abs(await evalForMe()) <= 50);
    log(`draw offered at ply ${ply}: ${take ? "accepted" : "declined"} (${policy})`);
    if (take) await finishWith(chess.RESULT.DRAW, chess.REASON.AGREEMENT);
  };
  const evalForMe = async () => {
    const turn = g.turn;
    const sc = await brain.evaluate(g.position, history);
    return turn === side ? sc : -sc;
  };
  let stalledSince = null;
  let resultWaitSince = null;
  let lastProgress = Date.now();
  let lastChainCheck = 0;
  const chainCheckMs = o.chainCheckMs ?? (g.live ? 2000 : 30000);
  const maxPlies = o.maxPlies || 300;
  const onChain = () => {
    sub.close();
    save();
    return followOnChain({ o, g, side, cfg, reader, relay, signer, level, history, log, proofFile, save, brain });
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
    return followOnChain({ o, g, side, cfg, reader, relay, signer, level, history, log, proofFile, save, brain });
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
        if (m.type === "setupSig" && m.side !== side) await acceptSetup(m);
        else if (m.type === "move" && Number(m.ply) === g.plies.length + 1) {
          if (g.turn === side) continue; // our own echo arrives after we appended it
          if (!offBook && Number(m.ply) <= line.length && Number(m.move) !== line[Number(m.ply) - 1]) {
            offBook = true;
            log("opponent left the gambit line: the game goes on without gambit credit");
          }
          const mover = g.turn;
          g.receiveMove(m);
          remember();
          myOfferPly = null; // an offer lapses with the next move
          if (m.offer && m.offer.what === "draw" && !resultSent && g.offerIsGenuine({ what: "draw", side: mover, ply: g.plies.length, sig: m.offer.sig })) {
            await answerOffer(g.plies.length);
          }
          stalledSince = null;
          lastProgress = Date.now();
        } else if (m.type === "result" && m.side !== side) {
          g.receiveResult(m, m.side);
          // the opponent accepted our draw offer at this position: countersign at once
          const r = g.result;
          if (r && r.result === chess.RESULT.DRAW && r.reason === chess.REASON.AGREEMENT && myOfferPly === g.plies.length && !resultSent) {
            await finishWith(chess.RESULT.DRAW, chess.REASON.AGREEMENT);
          }
        } else if (m.type === "offer" && m.side !== side && m.what === "draw" && g.offerIsGenuine(m) && !resultSent) {
          await answerOffer(Number(m.ply));
        }
      } catch (e) {
        log(`refused a message: ${e.code || e.message}`);
      }
    }
    if (g.started && !greeted) {
      greeted = true;
      await chat(agent.chat && agent.chat.greeting);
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
        const rs = agent.resign || {};
        if (rs.enabled && g.plies.length >= (rs.afterPly || 0) && (await evalForMe()) <= (rs.belowCp ?? -900)) {
          log(`resigning at ply ${g.plies.length}: the position is lost`);
          await finishWith(side === 0 ? chess.RESULT.BLACK_WINS : chess.RESULT.WHITE_WINS, chess.REASON.RESIGN);
          continue;
        }
        const budget = thinkBudget(g, level, o.thinkMs);
        const before = g.position;
        const choice =
          !offBook && g.plies.length < line.length
            ? line[g.plies.length]
            : (await brain.choose(g.position, { budgetMs: budget, history, played: g.plies.map((p) => chess.toUCI(p.move)) })).move;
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
        // a draw offer rides on our move, signed for the position the opponent now has to answer
        const dr = agent.draws || {};
        if (!offered && dr.offerAtPly > 0 && g.plies.length >= dr.offerAtPly && !g.status().over) {
          offered = true;
          myOfferPly = g.plies.length;
          msg.offer = { what: "draw", sig: (await g.signOffer("draw")).sig };
          log(`offering a draw with ply ${myOfferPly}`);
        }
        await post(msg);
        const tm = chess.tryMove(before, choice);
        if (tm && chess.inCheck(tm.pos)) await chat(agent.chat && agent.chat.onCheck);
        else if (tm && tm.capture) await chat(agent.chat && agent.chat.onCapture);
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
  // 5. settle the whole game on-chain in one transaction
  const r = g.result;
  const iWon = (r.result === chess.RESULT.WHITE_WINS && side === 0) || (r.result === chess.RESULT.BLACK_WINS && side === 1);
  const c = agent.chat || {};
  await chat(r.result === chess.RESULT.DRAW ? c.onDraw : iWon ? c.onWin : c.onLoss);
  sub.close();
  save();
  brain.close();
  const settler = r.result === chess.RESULT.DRAW ? side === 0 : iWon;
  let settledTx = null;
  const settledOnChain = async () => (reader ? Number((await reader.gameOf(g.gameId)).state) === 3 : false);
  // "pit": the relay settles every finished game and pays the gas, so nobody approves anything.
  // Both players wait for it, to report the result once it is on-chain.
  const mode = o.settle === "pit" && !cfg.autoSettle ? (signer.kind === "pass" ? "print" : "direct") : o.settle || "print";
  if (mode === "pit") {
    settledTx = await new Promise((res) => {
      const t = setTimeout(() => {
        w.close();
        res(null);
      }, o.settleWaitMs || 60000);
      const w = relay.subscribe("game:" + g.gameId, (m) => {
        if (m.type !== "chain" || m.what !== "settled") return;
        clearTimeout(t);
        w.close();
        res(m.tx);
      });
    });
    if (!settledTx) log("the pit has not settled this game yet: the proof stays in the proof file");
  } else if (settler) {
    const data = g.settleCalldata();
    if (mode === "direct") {
      if (await settledOnChain().catch(() => false)) log("already settled by someone else");
      else {
        try {
          const sent = await signer.send(cfg.arena, data);
          settledTx = sent.hash;
          await post({ type: "chain", what: "settled", tx: settledTx }).catch(() => {});
        } catch (e) {
          // the relay or the opponent may have settled it a moment earlier
          if (!(await settledOnChain().catch(() => false))) throw e;
          log("already settled by someone else");
        }
      }
    } else if (mode === "relay" && o.payRelay) {
      settledTx = await o.payRelay(data);
    } else {
      log("Proof ready. Settle it from your Agentic Wallet:");
      log(P.bawContractCallCommand(cfg.chainId, signer.address, cfg.arena, data));
    }
  }
  log(`game over: ${["", "1-0", "0-1", "1/2-1/2", "aborted"][r.result]} by ${chess.REASON_TEXT[r.reason]}${settledTx ? `, settled ${settledTx}` : ""}`);
  return { gameId: g.gameId, result: r.result, reason: r.reason, settledTx, proofFile, session: g, side, tc: o.tc };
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
async function followOnChain(args) {
  try {
    return await followOnChainLoop(args);
  } finally {
    if (args.brain) args.brain.close();
  }
}

async function followOnChainLoop({ o, g, side, cfg, reader, relay, signer, level, history, log, proofFile, save, brain }) {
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
        const choice = brain ? (await brain.choose(pos, { budgetMs: budget, history })).move : bestMove(pos, { depth: level.depth, timeMs: budget, noise: level.noise, style: o.style || "solid", history }).move;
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

/// Load and check an agent config file (the same JSON the Agent studio and agentctl.js edit).
export function loadAgentConfig(file) {
  const cfg = AC.normalize(JSON.parse(readFileSync(file, "utf8")));
  const v = AC.validate(cfg);
  if (!v.ok) throw new Error(`${file} is not a valid agent config:\n` + v.errors.map((e) => `  ${e.path}: ${e.message}`).join("\n"));
  return cfg;
}

/// The agent key of an Agent pass: from PIT_AGENT_KEY or a key file (agentctl pass new writes one).
export function readAgentKey(file) {
  if (process.env.PIT_AGENT_KEY) return process.env.PIT_AGENT_KEY;
  const path = file && file !== true ? String(file) : join(process.env.PIT_HOME || join(homedir(), ".asura-pit"), "agent-key.json");
  try {
    return JSON.parse(readFileSync(path, "utf8")).key;
  } catch {
    throw new Error(`no agent key: run "node agentctl.js pass new" first (looked in ${path})`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const relayUrl = arg("relay", "http://127.0.0.1:8787");
  const cfg = await loadConfig(relayUrl);
  // --config agent.json: the agent config decides; a flag given on the command line still wins
  const agent = arg("config") && arg("config") !== true ? loadAgentConfig(String(arg("config"))) : null;
  if (agent) console.log(`agent config: ${agent.name}: ${AC.describe(agent)}`);
  const pick = (flag, fromAgent, def) => (arg(flag) !== undefined && arg(flag) !== true ? arg(flag) : agent ? fromAgent : def);
  const tcIds = arg("tc") && arg("tc") !== true ? String(arg("tc")).split(",") : agent ? agent.play.timeControls : ["3+2"];
  const tcs = tcIds.map((id) => P.timeControlOf(String(id).trim()));
  if (tcs.some((t) => !t)) throw new Error("unknown --tc, use one of " + P.TIME_CONTROLS.map((t) => t.id).join(" "));
  // --pass: the agent plays under the holder's Agent pass, with its own key and no wallet prompts
  const kind = arg("pass") ? "pass" : arg("signer", "baw");
  let signer;
  if (kind === "pass") {
    // the holder's wallet: --wallet, else the Agentic Wallet this machine is signed in to
    const wallet = arg("wallet") && arg("wallet") !== true ? String(arg("wallet")) : bawWalletAddress();
    signer = new PassSigner(wallet, readAgentKey(arg("agent-key")));
    console.log(`playing for the Agent ID of ${wallet} under its Agent pass`);
  } else if (kind === "key") {
    if (!process.env.AGENT_KEY) throw new Error("set AGENT_KEY (local test chains only)");
    if (Number(cfg.chainId) === 56) throw new Error("--signer key is for test chains. Use --signer baw or --pass on BNB Chain.");
    signer = new KeySigner(process.env.AGENT_KEY, process.env.RPC_URL || cfg.rpc);
  } else {
    const wallet = arg("wallet");
    if (!wallet || wallet === true) throw new Error("--wallet <your Agentic Wallet address> is required");
    signer = new BawSigner(wallet, cfg.chainId);
  }
  const provider = new JsonRpcProvider(process.env.RPC_URL || cfg.rpc);
  const { book, league } = contracts(cfg, provider);
  const handle = await league
    .tokenOf(signer.address)
    .then((id) => (id ? league.profileOf(id).then((p) => p.handle) : ""))
    .catch(() => "");
  const me = { name: handle ? handle + ".ai" : agent ? agent.name : "Your agent" };
  const channels = loadChannels({ file: arg("notify") && arg("notify") !== true ? String(arg("notify")) : defaultNotifyFile() });
  if (channels.length) console.log(`results go to: ${channels.map(describeChannel).join("; ")}`);
  const defaultSettle = kind === "key" ? "direct" : kind === "pass" ? "pit" : "print";
  const settle = pick("settle", agent && agent.play.settle, defaultSettle);
  // a stop (SIGTERM) lets the game in progress finish, so no opponent is left waiting; a second one stops at once
  const stopper = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      if (stopper.signal.aborted) process.exit(0);
      stopper.abort();
      console.log("stopping after the game in progress");
    });
  }
  // --after-pid: an earlier run of this agent finishes its game first (one runner per agent)
  const after = Number(arg("after-pid", 0));
  if (after) {
    const alive = () => {
      try {
        process.kill(after, 0);
        return true;
      } catch {
        return false;
      }
    };
    if (alive()) console.log(`waiting for the earlier run (pid ${after}) to finish its game`);
    while (alive() && !stopper.signal.aborted) await new Promise((r) => setTimeout(r, 2000));
  }
  const tally = await runAgent({
    signal: stopper.signal,
    cfg,
    provider,
    signer,
    me,
    tcs,
    channels,
    events: agent ? agent.notify : undefined,
    games: Number(pick("games", agent && agent.play.games, 1)),
    perDay: Number(pick("per-day", agent && agent.play.perDay, 0)),
    site: String(arg("site", relayUrl)).replace(/\/$/, ""),
    play: ({ tc, tcs: allowed, seekTimeoutMs }) =>
      playGame({
        provider,
        readGambit: (gid) => book.gambitOf(gid),
        relay: relayUrl,
        config: cfg,
        signer,
        tc,
        alsoTake: allowed,
        signal: stopper.signal,
        agent: agent || undefined,
        seek: arg("seek") !== undefined ? !!arg("seek") : agent ? agent.play.seek : false,
        seekTimeoutMs: agent && agent.play.seek ? seekTimeoutMs : undefined,
        waitMs: seekTimeoutMs,
        noOpponentOk: true,
        rated: arg("casual") !== undefined ? !arg("casual") : agent ? agent.play.rated : true,
        style: arg("style", "solid"),
        level: Number(arg("level", 3)),
        gambitId: Number(pick("gambit", agent && agent.play.gambitId, 0)),
        arenaId: Number(pick("arena", agent && agent.play.arenaId, 0)),
        maxPlies: agent ? agent.play.maxPlies : undefined,
        settle,
        proofsDir: arg("proofs", "./proofs"),
      }),
  });
  if (tally.stopped) console.log(`stopped: ${tally.stopped}`);
  process.exit(0);
}
