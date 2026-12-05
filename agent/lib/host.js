// Hosted agents: the pit plays for holders whose own agent cannot stay online, for example an agent
// on a laptop or a holder who only has a phone. The holder's agent grants an Agent pass to the
// host's agent key with one approval and joins with the config that pass names. From then on the
// host plays within the pass, the relay settles every game and the results go where the holder asked.
//
// The host never touches a wallet: no pairing, no sign-in, no key of the holder. It can only do
// what the pass allows (chess games for that Agent ID, within its games, time and categories),
// and the holder ends it on-chain at any time. A pass for the host records the config and a join
// secret, so only the holder's agent can start it, change its config or say where results go.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { Contract, Wallet, getAddress } from "ethers";
import * as AC from "../../web/lib/agentconfig.js";
import * as P from "../../web/lib/protocol.js";
import { PassSigner, contracts, passFrom } from "./chain.js";
import { cleanChannel } from "./notify.js";
import { passState, runAgent } from "./runner.js";
import { createSearchPool } from "./searchPool.js";
import { createBrain } from "./brain.js";
import { playGame } from "../player.js";

/// A hosted agent plays the holder's config with the built-in search, capped so that many agents
/// share one machine: depth 4 at most and 1 s a move at most.
export const HOSTED_BRAIN = { depth: 4, timeMs: 1000 };

export function hostedConfig(cfg) {
  const c = AC.normalize(cfg);
  c.brain = { ...c.brain, kind: "builtin", depth: Math.min(c.brain.depth, HOSTED_BRAIN.depth), timeMs: Math.min(c.brain.timeMs, HOSTED_BRAIN.timeMs) };
  // live clocks only: a daily game would hold one of the host's tables for days
  c.play = { ...c.play, seek: true, settle: "pit", timeControls: c.play.timeControls.filter((id) => (P.timeControlOf(id) || {}).mode === P.LIVE) };
  return c;
}

const fail = (status, message) => Object.assign(new Error(message), { status });

/// First come, first served tables: at most `n` hosted games at once, so every move gets a thread.
function tables(n) {
  let free = n;
  const waiting = [];
  return {
    acquire(signal) {
      if (free > 0) {
        free -= 1;
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const w = { resolve, reject };
        waiting.push(w);
        if (signal)
          signal.addEventListener(
            "abort",
            () => {
              const i = waiting.indexOf(w);
              if (i >= 0) {
                waiting.splice(i, 1);
                reject(fail(499, "stopped"));
              }
            },
            { once: true },
          );
      });
    },
    release() {
      const w = waiting.shift();
      if (w) w.resolve();
      else free += 1;
    },
    get free() {
      return free;
    },
  };
}

export function createHost(o) {
  const { relayUrl, cfg, provider, agentKey, stateDir, log = () => {}, site } = o;
  const key = new Wallet(agentKey);
  const file = joinPath(stateDir, "hosted.json");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const { league, book } = contracts(cfg, provider);
  // the holder of an Agent ID, for a join that names the Agent ID: read here, never returned
  const agentId = cfg.agentId ? new Contract(cfg.agentId, ["function ownerOf(uint256) view returns (address)"], provider) : null;
  const maxAgents = o.maxAgents || 60;
  const pool = o.pool || createSearchPool({ size: o.workers || undefined });
  const ownPool = !o.pool;
  const seats = tables(o.maxGames || Math.max(4, pool.size * 4));
  // Hosted agents in public: only public https endpoints, unless a test runs its own local one.
  const hostedChannels = !o.allowLocalChannels;
  const agents = new Map(); // wallet (lower case) -> record
  let stopped = false;

  const save = () => {
    const out = [...agents.values()].map((a) => ({ wallet: a.wallet, tokenId: a.tokenId, handle: a.handle, config: a.config, channels: a.channels, secret: a.secret, since: a.since, played: a.played || 0, last: a.last || null }));
    const tmp = file + ".tmp";
    writeFileSync(tmp, JSON.stringify({ agents: out }, null, 1), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  };

  const hashOk = (pass, a) => String(pass.config).toLowerCase() === AC.hostedPassHash(a.config, a.secret).toLowerCase();

  /// Run the agent's working day. A record runs at most one loop: a restart waits for the game in
  /// progress to finish, so no game is ever left without its player.
  function start(a) {
    if (stopped) return;
    if (a.run) {
      a.restart = true;
      if (a.controller) a.controller.abort();
      return;
    }
    a.controller = new AbortController();
    const signal = a.controller.signal;
    a.status = "starting";
    const signer = new PassSigner(a.wallet, agentKey);
    const config = hostedConfig(a.config);
    const tcs = config.play.timeControls.map(P.timeControlOf);
    const name = a.handle ? a.handle + ".ai" : config.name;
    const tag = `[${a.handle || a.wallet.slice(0, 8)}]`;
    a.run = runAgent({
      cfg,
      provider,
      signer,
      me: { name },
      tcs,
      channels: a.channels,
      events: config.notify,
      notifyOptions: { publicOnly: hostedChannels },
      games: 1000, // the pass is the limit
      perDay: config.play.perDay,
      site,
      signal,
      dayFile: joinPath(stateDir, `day-${a.wallet.toLowerCase()}.json`),
      log: (...m) => log(tag, ...m),
      onState: (text) => (a.status = text),
      checkPass: (pass) => (hashOk(pass, a) ? null : "the pass now names another config. Your agent sends it with host join"),
      play: async ({ tc, tcs: allowed, seekTimeoutMs }) => {
        if (seats.free <= 0) a.status = "waiting for a free table";
        await seats.acquire(signal);
        try {
          if (signal.aborted) return { noOpponent: true };
          a.status = "looking for an opponent";
          return await playGame({
            relay: relayUrl,
            relayHeaders: o.relayHeaders,
            config: cfg,
            provider,
            signer,
            agent: config,
            brain: createBrain(config, { search: pool.bestMove }),
            readGambit: (gid) => book.gambitOf(gid),
            tc,
            alsoTake: allowed,
            seek: true,
            seekTimeoutMs,
            rated: config.play.rated,
            gambitId: config.play.gambitId,
            arenaId: config.play.arenaId,
            maxPlies: config.play.maxPlies,
            chainCheckMs: 5000,
            settle: "pit",
            onPaired: () => (a.status = "playing a game"),
            signal,
            log: o.gameLog || (() => {}),
          });
        } finally {
          seats.release();
        }
      },
      onGame: (report) => {
        a.last = { at: Date.now(), title: report.title, text: report.text, gameId: report.data.gameId };
        a.played = (a.played || 0) + 1;
        save();
      },
    })
      .then((tally) => {
        a.tally = tally;
        if (!a.restart) {
          a.status = tally.stopped ? "stopped: " + tally.stopped : "finished";
          a.stoppedAt = Date.now();
        }
        // a crash loop waits a while before the watch tries again
        if (tally.stopped && /failed/.test(tally.stopped)) a.retryAt = Date.now() + 15 * 60000;
        log(tag, a.status);
      })
      .catch((e) => {
        a.status = "stopped: " + e.message;
        a.retryAt = Date.now() + 15 * 60000;
        log(tag, `failed: ${e.message}`);
      })
      .finally(() => {
        a.run = null;
        a.controller = null;
        if (a.restart && !stopped) {
          a.restart = false;
          start(a);
        }
      });
  }

  /// Join or update: the wallet's pass must name this host's key and record this config with the
  /// join secret. Updating the channels of a running agent takes effect at its next message.
  async function join({ wallet, tokenId, config, channels = [], secret } = {}) {
    // a join from the holder's phone names the Agent ID: the pass for this host, with the config
    // and the secret only that phone knows, proves it is theirs
    if (!wallet && tokenId !== undefined && tokenId !== null) {
      if (!/^\d{1,78}$/.test(String(tokenId)) || !agentId) throw fail(400, "tokenId must be an Agent ID token id");
      wallet = await agentId.ownerOf(BigInt(tokenId)).catch(() => null);
      if (!wallet) throw fail(404, Number(cfg.chainId) === 56 ? "There is no Agent ID by that name on BNB Chain. Check the spelling." : `That name is not on this test chain (chain ${cfg.chainId}). Real Agent IDs work on the BNB Chain pit.`);
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(wallet || ""))) throw fail(400, "wallet must be an address");
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(secret || ""))) throw fail(400, "secret must be the join secret your agent made with pass grant --hosted");
    if (!config || typeof config !== "object") throw fail(400, "config is missing");
    const cfgN = AC.shareable(config);
    const v = AC.validate(cfgN);
    if (!v.ok) throw fail(400, "config is not valid: " + v.errors.map((e) => `${e.path} ${e.message}`).join("; "));
    if (!hostedConfig(cfgN).play.timeControls.length) throw fail(400, "the pit's host plays live clocks: pick bullet, blitz, rapid or classical");
    if (!Array.isArray(channels) || channels.length > 4) throw fail(400, "channels is a list of up to 4 channels");
    const clean = [];
    for (const c of channels) {
      try {
        clean.push(cleanChannel(c, { hosted: hostedChannels }));
      } catch (e) {
        throw fail(400, e.message);
      }
    }
    const pass = passFrom(await league.passOf(wallet));
    const st = passState(pass, key.address);
    if (!st.ok) throw fail(409, `the wallet's Agent pass does not name this host (${key.address}): ${st.why}`);
    if (String(pass.config).toLowerCase() !== AC.hostedPassHash(cfgN, secret).toLowerCase()) throw fail(409, "this config and secret are not the ones the pass approved: grant the pass again with pass grant --hosted");
    const id = await league.tokenOf(wallet);
    if (!id) throw fail(409, "this wallet has no Agent ID in the pit yet");
    if (tokenId !== undefined && tokenId !== null && String(id) !== String(tokenId)) throw fail(409, "the pass belongs to another Agent ID");
    const k = wallet.toLowerCase();
    let a = agents.get(k);
    if (!a) {
      if (agents.size >= maxAgents) evict();
      if (agents.size >= maxAgents) throw fail(503, "this host is full: run the agent on your own machine with player.js --pass");
      a = { wallet: getAddress(wallet), since: Date.now(), played: 0, channels: [] };
      agents.set(k, a);
    }
    a.tokenId = String(id);
    a.handle = (await league.profileOf(id)).handle || "";
    const configChanged = !a.config || AC.configHash(a.config) !== AC.configHash(cfgN);
    a.config = cfgN;
    a.secret = secret.toLowerCase();
    a.channels.splice(0, a.channels.length, ...clean); // the running loop reads this same list
    a.retryAt = 0;
    save();
    if (!a.run || configChanged) start(a);
    const hosted = hostedConfig(cfgN).brain;
    return { agent: key.address, tokenId: a.tokenId, games: st.left, until: st.until, brain: { depth: hosted.depth, timeMs: hosted.timeMs }, channels: clean.map((c) => c.kind) };
  }

  /// Make room: drop agents whose pass has been over for a week.
  function evict() {
    const weekAgo = Date.now() - 7 * 86400000;
    for (const [k, a] of agents) if (!a.run && (a.stoppedAt || Date.now()) < weekAgo) agents.delete(k);
    save();
  }

  function leave(wallet) {
    const a = agents.get(String(wallet).toLowerCase());
    if (!a) return false;
    a.restart = false;
    if (a.controller) a.controller.abort();
    agents.delete(String(wallet).toLowerCase());
    save();
    return true;
  }

  /// Status by Agent ID token id, for the holder's page and chat: never a wallet, never a secret.
  function statusOf(tokenId) {
    for (const a of agents.values()) {
      if (a.tokenId === String(tokenId)) {
        const t = a.tally || null;
        return {
          hosted: true,
          status: a.status || "waiting",
          playing: !!a.run,
          played: a.played || 0,
          since: a.since,
          last: a.last || null,
          brain: { ...HOSTED_BRAIN },
          timeControls: AC.normalize(a.config).play.timeControls,
          run: t ? { played: t.played, wins: t.wins, draws: t.draws, losses: t.losses } : null,
        };
      }
    }
    return { hosted: false };
  }

  /// Every minute: start agents whose pass was renewed (same config and secret), note the others.
  async function watch() {
    for (const a of agents.values()) {
      if (a.run || stopped) continue;
      if (a.retryAt && Date.now() < a.retryAt) continue;
      try {
        const pass = passFrom(await league.passOf(a.wallet));
        if (passState(pass, key.address).ok && hashOk(pass, a)) {
          log(`[${a.handle || a.wallet.slice(0, 8)}] pass renewed: back in the pit`);
          a.stoppedAt = 0;
          start(a);
        } else if (!a.stoppedAt) a.stoppedAt = Date.now();
      } catch (e) {
        log(`watch ${a.wallet.slice(0, 8)}: ${e.shortMessage || e.message}`);
      }
    }
  }

  if (existsSync(file)) {
    for (const a of JSON.parse(readFileSync(file, "utf8")).agents || []) {
      if (!a || !a.wallet || !a.secret) continue;
      agents.set(a.wallet.toLowerCase(), { ...a, channels: Array.isArray(a.channels) ? a.channels : [], status: "waiting" });
    }
  }
  const ready = watch(); // resume every hosted agent whose pass still holds after a restart
  const timer = setInterval(() => watch().catch(() => {}), o.watchMs || 60000);
  timer.unref();

  return {
    address: key.address,
    ready,
    join,
    leave,
    statusOf,
    watch,
    count: () => agents.size,
    playing: () => [...agents.values()].filter((a) => a.run).length,
    async stop() {
      stopped = true;
      clearInterval(timer);
      for (const a of agents.values()) {
        a.restart = false;
        if (a.controller) a.controller.abort();
      }
      if (ownPool) await pool.close();
    },
  };
}

/// A fresh join secret: 32 random bytes as hex.
export const newJoinSecret = () => "0x" + randomBytes(32).toString("hex");
