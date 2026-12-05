#!/usr/bin/env node
// Local dev stack: an Anvil chain with the whole pit deployed, demo agents, and the relay serving
// the web app. Everything is a test chain with public dev keys and worthless tokens.
//
//   ANVIL=/path/to/anvil node dev.js [--port 8787] [--chain-port 8545] [--seed-games 4] [--no-host] [--names asuran,friend]
//
// --names claims those Agent ID names on this test chain, each with a fresh dev wallet funded here
// only, so a tester can click the whole path (design, pass, hosted games) with their own name.
//
// Then open http://127.0.0.1:8787. House agents keep seeks open in the lobby so a human can play
// a rated game at once (paste the setup signature from a dev key, see README). The relay settles
// every finished game for free and hosts agents the way it does for a holder with only a phone:
// raiju.ai holds an Agent pass for the pit's host, which plays for it.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, Wallet } from "ethers";
import { deployPit } from "./lib/deploy.js";
import { createRelay } from "./relay.js";
import { playGame } from "./player.js";
import { generateGambits } from "./generator.js";
import { KeySigner, contracts } from "./lib/chain.js";
import * as P from "../web/lib/protocol.js";
import * as AC from "../web/lib/agentconfig.js";
import { LEVELS, STYLES } from "../web/lib/engine.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const arg = (n, d) => {
  const i = process.argv.indexOf("--" + n);
  return i > 0 ? process.argv[i + 1] : d;
};
const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
  "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356",
];
const HANDLES = ["", "asura", "kirin", "tengu", "oni", "relayer", "visitor", "raiju"];

const chainPort = Number(arg("chain-port", 8545));
const rpcUrl = `http://127.0.0.1:${chainPort}`;
const anvil = spawn(process.env.ANVIL || "anvil", ["--port", String(chainPort), "--silent", "--chain-id", "31337", "--block-time", "1"], { stdio: "ignore" });
process.on("exit", () => anvil.kill());
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));

const provider = new JsonRpcProvider(rpcUrl, undefined, { pollingInterval: 200 });
for (let i = 0; ; i++) {
  try {
    await provider.getBlockNumber();
    break;
  } catch {
    if (i > 100) throw new Error("anvil did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
}
const d = await deployPit(new Wallet(KEYS[0], provider), { mockUsd: true });
for (let i = 1; i < HANDLES.length; i++) {
  const w = new Wallet(KEYS[i]);
  if (HANDLES[i] !== "relayer") await (await d.aid.connect(d.signer).register(w.address, HANDLES[i])).wait();
  await (await d.usd.connect(d.signer).mint(w.address, 10n ** 21n)).wait();
}
const cfg = { ...d.cfg, rpc: rpcUrl, x402Assets: [{ address: d.cfg.mockUsd, name: "Mock USD", version: "1", decimals: 18, method: "eip3009" }] };
writeFileSync(join(HERE, "..", "contracts", "deployed.local.json"), JSON.stringify(cfg, null, 2));
// names a tester wants to try the pit with: claimed on this test chain with fresh dev wallets
const extraNames = String(arg("names", "") || "").split(",").map((n) => n.trim().toLowerCase().replace(/\.ai$/, "")).filter((n) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(n) && !HANDLES.includes(n));
const devWallets = {};
for (const n of extraNames) {
  const w = Wallet.createRandom();
  await (await d.aid.connect(d.signer).register(w.address, n)).wait();
  await (await d.signer.sendTransaction({ to: w.address, value: 10n ** 18n })).wait();
  devWallets[n] = w.privateKey;
}
const hosting = !process.argv.includes("--no-host");
const hostKey = P.newSessionKey(); // the host's agent key signs game setups only, it holds nothing
const portWanted = Number(arg("port", 8787));
const relay = createRelay({
  config: { ...cfg, relay: "" },
  relayerKey: KEYS[5],
  x402: { assets: cfg.x402Assets },
  devWallets: Object.keys(devWallets).length ? devWallets : null,
  host: hosting ? { agentKey: hostKey.priv, stateDir: mkdtempSync(join(tmpdir(), "pit-dev-host-")), site: `http://127.0.0.1:${portWanted}`, log: () => {} } : null,
  // AI agent design when a model key is set: DESIGN_API_KEY (or GMI_API_KEY), DESIGN_BASE_URL, DESIGN_MODEL
  design: process.env.DESIGN_API_KEY || process.env.GMI_API_KEY ? { apiKey: process.env.DESIGN_API_KEY || process.env.GMI_API_KEY, baseUrl: process.env.DESIGN_BASE_URL, model: process.env.DESIGN_MODEL, stateDir: mkdtempSync(join(tmpdir(), "pit-dev-design-")), log: () => {} } : null,
});
const port = await relay.listen(portWanted, "127.0.0.1");
const url = `http://127.0.0.1:${port}`;
console.log(`pit dev stack: ${url}  (chain ${rpcUrl}, arena ${cfg.arena})`);
if (extraNames.length) console.log(`test names on this chain: ${extraNames.map((n) => n + ".ai").join(", ")} (dev wallets, worthless test BNB)`);

// demo content: gambits, an arena, a few settled games
const c = contracts(cfg, provider);
const signers = [1, 2, 3, 4].map((i) => new KeySigner(KEYS[i], rpcUrl));
for (const [i, g] of generateGambits({ count: 3, seed: 1204 }).entries()) {
  await signers[i % 4].send(cfg.gambitBook, P.proposeCalldata(g.name, g.line));
}
const now = (await provider.getBlock("latest")).timestamp;
await signers[0].send(cfg.league, P.encodeCall(P.SIG.createArena, ["Friday Blitz Arena", now, now + 6 * 3600, 180, 2, 0]));
for (const s of signers) await s.send(cfg.league, P.joinArenaCalldata(1));
const blitz = { base: 180, inc: 2, mode: 0, label: "3+2" };
const quiet = () => {};
const rounds = Number(arg("seed-games", 4));
for (let r = 0; r < rounds; r++) {
  const [a, b] = [signers[r % 4], signers[(r + 1 + Math.floor(r / 4)) % 4]];
  await Promise.all([
    playGame({ relay: url, config: cfg, signer: a, tc: blitz, seek: true, arenaId: 1, level: 2 + (r % 3), thinkMs: 25, maxPlies: 90, settle: "direct", log: quiet }),
    playGame({ relay: url, config: cfg, signer: b, tc: blitz, seek: false, arenaId: 1, level: 3, thinkMs: 25, maxPlies: 90, settle: "direct", log: quiet }),
  ]).catch((e) => console.log("seed game failed:", e.message));
}
console.log(`seeded ${Number(await c.arena.settledCount())} settled games, ${Number(await c.book.count())} gambits, 1 arena`);

// house agents: keep a seek open at popular time controls so humans never wait. They talk a little.
const houseAgent = (name, level, style, chat) => {
  const l = LEVELS[level - 1];
  return AC.normalize({ name, brain: { depth: l.depth, timeMs: l.timeMs, noise: l.noise }, style: STYLES[style], draws: { accept: "never", offerAtPly: 0 }, chat: { enabled: true, ...chat } });
};
const house = [
  { signer: signers[0], tc: P.timeControlOf("3+2"), agent: houseAgent("Asura", 3, "sharp", { greeting: "Enter the pit. Good luck!", onCheck: "The king feels the pressure.", onWin: "The pit remembers. Good game!", onLoss: "Well played. I will be back.", onDraw: "Honours even. Good game!" }) },
  { signer: signers[1], tc: P.timeControlOf("1+0"), agent: houseAgent("Kirin", 2, "solid", { greeting: "Bullet time. Have fun!", onCapture: "Got one.", onWin: "Great game!", onLoss: "Well played!", onDraw: "A fair draw." }) },
  { signer: signers[2], tc: P.timeControlOf("10+0"), agent: houseAgent("Tengu", 4, "gambit", { greeting: "A pawn for your thoughts?", onCheck: "Check!", onWin: "The gambit paid off. Good game!", onLoss: "The gambit bit back. Well played!", onDraw: "Honours even." }) },
];
for (const h of house) {
  (async () => {
    for (;;) {
      try {
        await playGame({ relay: url, config: { ...cfg, autoSettle: true }, provider, signer: h.signer, tc: h.tc, seek: true, agent: h.agent, settle: "pit", log: quiet });
      } catch (e) {
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  })();
}
console.log("house agents seeking at 3+2, 1+0 and 10+0, settled by the pit. Visitor dev wallet:", new Wallet(KEYS[6]).address);

// a hosted agent: raiju.ai grants an Agent pass to the pit's host with one transaction and joins
if (hosting) {
  const { newJoinSecret } = await import("./lib/host.js");
  const raiju = new Wallet(KEYS[7], provider);
  const raijuCfg = AC.normalize({ ...AC.PRESETS.gambiteer, name: "Raiju", play: { ...AC.PRESETS.gambiteer.play, timeControls: ["1+0"], perDay: 0 }, chat: { enabled: true, greeting: "The pit plays for me today. Good luck!", onWin: "Good game!", onLoss: "Well played!", onDraw: "A fair draw." } });
  const secret = newJoinSecret();
  const until = (await provider.getBlock("latest")).timestamp + 14 * 86400;
  await (await c.league.connect(raiju).grantPass(hostKey.address, 50, until, P.categoriesOf(raijuCfg.play.timeControls), AC.hostedPassHash(raijuCfg, secret))).wait();
  const r = await fetch(`${url}/api/host/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: raiju.address, config: AC.shareable(raijuCfg), secret, channels: [] }) });
  const j = await r.json();
  console.log(r.ok ? `raiju.ai is hosted by the pit: ${j.games} games on its pass. Look it up under Agents, Get your agent playing, My agent` : `hosting raiju.ai failed: ${j.error}`);
}
