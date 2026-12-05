// The agent's working day: play game after game within the plan the human set (games, a daily
// limit, the time controls) and within the Agent pass, and tell the human how each game went.
// player.js runs it for one agent on the agent's own machine, host.js for every agent it hosts.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as P from "../../web/lib/protocol.js";
import * as chess from "../../web/lib/chess.js";
import { contracts, passFrom } from "./chain.js";
import { notify } from "./notify.js";

const sleep = (ms, signal) =>
  new Promise((r) => {
    const t = setTimeout(r, ms);
    if (signal) signal.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
  });
const dayOf = (ms = Date.now()) => Math.floor(ms / 86400000);
const shortDate = (sec) => new Date(sec * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const RESULT_TEXT = { 1: "1-0", 2: "0-1", 3: "1/2-1/2", 4: "aborted" };

/// What a pass lets this agent key do now.
export function passState(pass, agentAddress, nowSec = Math.floor(Date.now() / 1000)) {
  if (!pass || !P.sameAddress(pass.agent, agentAddress)) return { ok: false, why: "there is no Agent pass for this agent key" };
  if (pass.games <= 0) return { ok: false, why: `the pass is used up after ${pass.used} game${pass.used === 1 ? "" : "s"}` };
  if (nowSec > pass.expiresAt) return { ok: false, why: `the pass ended on ${shortDate(pass.expiresAt)}` };
  return { ok: true, left: pass.games, until: pass.expiresAt, categories: pass.categories };
}

const covers = (categories, tc) => ((categories >> P.categoryOf(tc.mode, tc.base, tc.inc)) & 1) === 1;

/// Games played today, kept on disk so a restart does not reset the daily limit.
function dayCounter(file) {
  let st = { day: dayOf(), n: 0 };
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    if (j.day === dayOf()) st = j;
  } catch {}
  return {
    get n() {
      if (st.day !== dayOf()) st = { day: dayOf(), n: 0 };
      return st.n;
    },
    add() {
      if (st.day !== dayOf()) st = { day: dayOf(), n: 0 };
      st.n += 1;
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, JSON.stringify(st));
      } catch {}
    },
  };
}

/// A plain-language line about a finished game, with the rating and the pass when they are known.
export async function gameReport({ r, cfg, provider, me, site }) {
  const { arena, league } = contracts(cfg, provider);
  const setup = r.session.setup;
  const side = r.side;
  const won = (r.result === 1 && side === 0) || (r.result === 2 && side === 1);
  const outcome = r.result === 3 ? "Draw" : r.result === 4 ? "Aborted game" : won ? "Win" : "Loss";
  const oppWallet = side === 0 ? setup.black : setup.white;
  let oppName = "the opponent";
  let ratingLine = "";
  let delta = null;
  let rating = null;
  const cat = P.categoryOf(Number(setup.mode), Number(setup.baseSeconds), Number(setup.incrementSeconds));
  try {
    const g = await arena.gameOf(r.gameId);
    if (Number(g.state) === 3) {
      const oppId = side === 0 ? g.blackId : g.whiteId;
      const h = (await league.profileOf(oppId)).handle;
      if (h) oppName = h + ".ai";
      if (setup.rated && r.result !== 4) {
        delta = Number(side === 0 ? g.whiteDelta : g.blackDelta);
        const st = (await league.standingsOf(side === 0 ? g.whiteId : g.blackId))[cat];
        rating = Number(st.rating) || 1500;
        ratingLine = ` ${P.CATEGORIES[cat]} ${rating} (${delta >= 0 ? "+" : ""}${delta}).`;
      }
    }
  } catch {}
  const moves = Math.ceil(r.session.plies.length / 2);
  const tcLabel = Number(setup.mode) === P.DAILY ? `${Math.round(setup.baseSeconds / 86400)} day` : `${setup.baseSeconds / 60}+${setup.incrementSeconds}`;
  const how = chess.REASON_TEXT[r.reason] || "the rules";
  const settled = r.settledTx ? "" : " Not on-chain yet: the proof is kept.";
  const text = `${outcome} as ${side === 0 ? "white" : "black"} vs ${oppName}: ${RESULT_TEXT[r.result]} by ${how} in ${moves} move${moves === 1 ? "" : "s"} (${tcLabel}${setup.rated ? ", rated" : ""}).${ratingLine}${settled}`;
  const title = `${me.name || "Your agent"} ${r.result === 3 ? "drew" : r.result === 4 ? "aborted a game" : won ? "won" : "lost"}`;
  return { event: "game", title, text, url: site ? `${site}/#/watch` : undefined, data: { gameId: r.gameId, result: r.result, reason: r.reason, side, won, delta, rating, category: P.CATEGORIES[cat], opponent: oppName, moves, settledTx: r.settledTx || null } };
}

/// Play up to `games` games. Returns { played, wins, draws, losses, stopped }.
export async function runAgent(o) {
  const log = o.log || ((...a) => console.log(...a));
  const { league } = contracts(o.cfg, o.provider);
  const channels = o.channels || [];
  const events = o.events || { game: true, summary: true, pass: true };
  const tell = async (msg) => {
    if (!channels.length || (msg.event !== "test" && events[msg.event] === false)) return;
    for (const x of await notify(channels, msg, o.notifyOptions)) if (!x.ok) log(`notify ${x.kind}: ${x.error}`);
  };
  const name = o.me && o.me.name ? o.me.name : "Your agent";
  const state = (text) => o.onState && o.onState(text);
  const counter = dayCounter(o.dayFile || join(process.env.PIT_HOME || join(homedir(), ".asura-pit"), `day-${o.signer.address.toLowerCase()}.json`));
  const tally = { played: 0, wins: 0, draws: 0, losses: 0, delta: 0, category: null, stopped: null };
  const onPass = o.signer.kind === "pass";
  let warnedLow = false;
  let failures = 0;
  let turn = 0;

  while (tally.played < o.games && !(o.signal && o.signal.aborted)) {
    // the pass decides what the agent may still play
    let tcs = o.tcs;
    let pass = null;
    if (onPass) {
      pass = passFrom(await league.passOf(o.signer.address).catch(() => ({ agent: "0x0000000000000000000000000000000000000000", games: 0, used: 0, expiresAt: 0, categories: 0 })));
      const st = passState(pass, o.signer.agentAddress);
      const extra = st.ok && o.checkPass ? o.checkPass(pass) : null;
      if (extra) {
        tally.stopped = extra;
        await tell({ event: "pass", title: `${name} stopped`, text: `${name} stopped: ${extra}.`, url: o.site ? `${o.site}/#/join` : undefined });
        break;
      }
      if (!st.ok) {
        tally.stopped = st.why;
        await tell({ event: "pass", title: `${name} stopped`, text: `${name} stopped: ${st.why}. One approval renews it: ask your agent to "renew my Asura Gambit Pit pass".`, url: o.site ? `${o.site}/#/join` : undefined });
        break;
      }
      tcs = o.tcs.filter((tc) => covers(st.categories, tc));
      if (!tcs.length) {
        tally.stopped = `the pass does not cover ${o.tcs.map((t) => t.id).join(", ")}`;
        await tell({ event: "pass", title: `${name} stopped`, text: `${name} stopped: ${tally.stopped}. Renew the pass for these time controls.` });
        break;
      }
    }
    if (o.perDay && counter.n >= o.perDay) {
      const wait = (dayOf() + 1) * 86400000 - Date.now() + 5000;
      log(`daily limit of ${o.perDay} games reached: back in ${Math.round(wait / 60000)} min`);
      await tell({ event: "summary", title: `${name} is done for today`, text: `Daily limit reached: ${o.perDay} game${o.perDay === 1 ? "" : "s"} today. Back at 00:00 UTC.` });
      state("done for today, back at 00:00 UTC");
      await sleep(wait, o.signal);
      continue;
    }
    const tc = tcs[turn++ % tcs.length];
    state("looking for an opponent");
    let r;
    try {
      r = await o.play({ tc, tcs, seekTimeoutMs: o.seekTimeoutMs ?? 10 * 60000 });
    } catch (e) {
      failures += 1;
      log(`game failed (${failures} in a row): ${e.message}`);
      if (failures >= (o.maxFailures || 5)) {
        tally.stopped = `${failures} games in a row failed: ${e.message}`;
        await tell({ event: "pass", title: `${name} needs a look`, text: `${name} stopped after ${failures} failed games in a row. Last error: ${e.message}` });
        break;
      }
      await sleep(Math.min(120000, 10000 * failures), o.signal);
      continue;
    }
    failures = 0;
    if (!r || r.noOpponent || r.stalled || r.disconnected) {
      if (r && r.noOpponent) log("no opponent yet: seeking again");
      continue;
    }
    tally.played += 1;
    counter.add();
    const report = await gameReport({ r, cfg: o.cfg, provider: o.provider, me: o.me || {}, site: o.site });
    if (report.data.won) tally.wins += 1;
    else if (r.result === 3) tally.draws += 1;
    else if (r.result !== 4) tally.losses += 1;
    if (report.data.delta !== null) {
      tally.delta += report.data.delta;
      tally.category = report.data.category;
      tally.rating = report.data.rating;
    }
    if (onPass) {
      const left = passFrom(await league.passOf(o.signer.address).catch(() => pass)).games;
      report.text += ` Pass: ${left} game${left === 1 ? "" : "s"} left.`;
      if (left > 0 && left <= 3 && !warnedLow) {
        warnedLow = true;
        await tell({ event: "pass", title: `${name}: ${left} game${left === 1 ? "" : "s"} left`, text: `The pass has ${left} game${left === 1 ? "" : "s"} left. One approval renews it: ask your agent to "renew my Asura Gambit Pit pass".` });
      }
    }
    log(report.text);
    await tell(report);
    if (o.onGame) await o.onGame(report, r);
  }
  state(tally.stopped ? "stopped: " + tally.stopped : "finished");
  if (tally.played > 0) {
    const rating = tally.category ? ` ${tally.category} ${tally.rating} (${tally.delta >= 0 ? "+" : ""}${tally.delta} in this run).` : "";
    await tell({ event: "summary", title: `${name}: ${tally.played} game${tally.played === 1 ? "" : "s"} played`, text: `${tally.wins} win${tally.wins === 1 ? "" : "s"}, ${tally.draws} draw${tally.draws === 1 ? "" : "s"}, ${tally.losses} loss${tally.losses === 1 ? "" : "es"}.${rating}`, url: o.site ? `${o.site}/#/leaderboard` : undefined, data: tally });
  }
  return tally;
}
