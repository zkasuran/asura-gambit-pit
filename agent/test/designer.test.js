// AI agent design: three per Agent ID, every field clamped to what the pit plays, openings replayed,
// chat cut to one clean line, and a failed design costs the holder nothing.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as AC from "../../web/lib/agentconfig.js";
import { keccak256 } from "../../web/lib/abi.js";
import { configFromModel, createDesigner, jsonFromReply, legalLine } from "../lib/designer.js";

const idOf = (name) => BigInt(keccak256(new TextEncoder().encode(name))).toString();
const KNOWN = new Set(["kirin", "tengu", "oni", "raiju", "busy"].map(idOf));

let srv;
let base;
let reply = () => ({ status: 200, content: "{}" });
const asks = [];

before(async () => {
  // a stand-in for an OpenAI-compatible model endpoint
  srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      asks.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
      const r = await reply(JSON.parse(raw));
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: r.content } }] }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${srv.address().port}/v1`;
});
after(() => srv.close());

const designer = (over = {}) =>
  createDesigner({
    stateDir: mkdtempSync(join(tmpdir(), "agp-design-")),
    apiKey: "test-key",
    baseUrl: base,
    model: "test/model",
    ownerOf: async (id) => (KNOWN.has(String(id)) ? "0x00000000000000000000000000000000000000aa" : null),
    ...over,
  });

const SAMPLE = {
  name: "Knight Riot",
  card: "Sacrifices knights early and hunts the king",
  brain: { depth: 4, timeMs: 1200, noise: 60 },
  style: { material: 0.7, position: 1.1, structure: 0.5, development: 1.6, attack: 2.4 },
  openings: { white: ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4"], black: ["e2e4", "c7c5"] },
  clocks: ["blitz", "bullet"],
  draws: { accept: "never", offerAtPly: 0 },
  resign: { enabled: true, belowCp: -1200, afterPly: 40 },
  chat: { greeting: "Hold on to your knights!", onCheck: "Check, and more to come.", onCapture: "Tasty.", onWin: "The riot wins. Good game!", onLoss: "Well played, I will be back.", onDraw: "A fair fight." },
  why: "Aggressive development and attack weights with open games.",
};

test("a model's answer becomes a config the pit can play", () => {
  const { config, why } = configFromModel(SAMPLE);
  assert.ok(AC.validate(config).ok);
  assert.equal(config.name, "Knight Riot");
  assert.deepEqual(config.play.timeControls, ["3+2", "5+0", "1+0", "2+1"]);
  assert.equal(config.style.attack, 2.4);
  assert.deepEqual(config.openings.white, ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4"]);
  assert.equal(config.brain.kind, "builtin");
  assert.equal(config.play.settle, "pit");
  assert.match(why, /attack/);
});

test("whatever the answer says, every value lands inside the pit's limits", () => {
  const wild = {
    name: "x".repeat(90),
    card: "Fast\u0000 and \u00e9 wild \nline that is far too long for a card on the leaderboard of the pit",
    brain: { kind: "uci", depth: 99, timeMs: -5, noise: 1e9, uci: { command: "rm -rf /" }, llm: { baseUrl: "http://evil", keyEnv: "HOME" } },
    style: { material: -4, attack: "lots", position: 9 },
    openings: { white: ["e2e4", "e2e4", "d2d4"], black: ["zz99", "e7e5"] },
    clocks: ["hyper", "daily"],
    draws: { accept: "sometimes", offerAtPly: 9999 },
    resign: { enabled: "yes", belowCp: 50, afterPly: -3 },
    chat: { greeting: "Visit https://scam.example now " + "and ".repeat(60), onWin: 42 },
    play: { settle: "direct", games: 1000000, arenaId: 7 },
    extra: { anything: true },
  };
  const { config } = configFromModel(wild);
  assert.ok(AC.validate(config).ok, JSON.stringify(AC.validate(config).errors));
  assert.equal([...config.name].length, 24);
  assert.ok(config.card.length <= 64 && /^[\x20-\x7e]*$/.test(config.card));
  assert.deepEqual([config.brain.kind, config.brain.depth, config.brain.timeMs, config.brain.noise], ["builtin", 5, 100, 300]);
  assert.equal(config.brain.uci.command, "", "an engine command never comes from a design");
  assert.equal(config.brain.llm.baseUrl, AC.DEFAULTS.brain.llm.baseUrl);
  assert.deepEqual([config.style.material, config.style.attack, config.style.position], [0, 1, 3]);
  assert.deepEqual(config.openings.white, ["e2e4"], "cut at the first illegal move");
  assert.deepEqual(config.openings.black, []);
  assert.deepEqual(config.play.timeControls, ["1d"]);
  assert.equal(config.play.settle, "pit");
  assert.equal(config.play.arenaId, 0);
  assert.equal(config.draws.accept, "even");
  assert.equal(config.draws.offerAtPly, 200);
  assert.deepEqual([config.resign.enabled, config.resign.belowCp, config.resign.afterPly], [false, -300, 10]);
  assert.ok(!config.chat.greeting.includes("http") && config.chat.greeting.length <= 80);
  assert.equal(config.chat.onWin, "42");
});

test("an opening line is replayed from the start position", () => {
  assert.deepEqual(legalLine(["e2e4", "e7e5", "g1f3", "b8c6", "f1b5", "a7a6", "b5a4"]), ["e2e4", "e7e5", "g1f3", "b8c6", "f1b5", "a7a6", "b5a4"]);
  assert.deepEqual(legalLine(["e2e4", "e7e5", "e1e2", "e8e7", "e2e3"]), ["e2e4", "e7e5", "e1e2", "e8e7", "e2e3"]);
  assert.deepEqual(legalLine(["e2e5"]), []);
  assert.equal(legalLine(new Array(30).fill(0).map((_, i) => (i % 4 === 0 ? "g1f3" : i % 4 === 1 ? "g8f6" : i % 4 === 2 ? "f3g1" : "f6g8"))).length, 10);
  assert.deepEqual(jsonFromReply('Sure! ```json\n{"name":"A"}\n``` enjoy'), { name: "A" });
  assert.throws(() => jsonFromReply("no design here"), /holds no design/);
  assert.equal(jsonFromReply("Here it is: {\u201cname\u201d: \u201cSmart Quotes\u201d}").name, "Smart Quotes", "a reply copied from a chat app with smart quotes");
});

test("three designs per Agent ID, kept under it, and parallel requests cannot pass the limit", async () => {
  reply = () => ({ status: 200, content: JSON.stringify(SAMPLE) });
  const d = designer();
  const first = await d.design({ name: "Kirin.ai", prompt: "a reckless knight attacker", ip: "1.1.1.1" });
  assert.equal(first.left, 2);
  assert.equal(first.design.config.name, "Knight Riot");
  assert.equal(asks.at(-1).auth, "Bearer test-key");
  assert.equal(asks.at(-1).body.model, "test/model");
  assert.match(asks.at(-1).body.messages[1].content, /a reckless knight attacker/);
  const all = await Promise.allSettled([1, 2, 3, 4].map((i) => d.design({ name: "kirin", prompt: `design ${i}`, ip: `2.2.2.${i}` })));
  assert.equal(all.filter((r) => r.status === "fulfilled").length, 2, "only two more fit");
  assert.ok(all.filter((r) => r.status === "rejected").every((r) => r.reason.status === 429 && /3 AI designs/.test(r.reason.message)));
  const kept = d.designsOf(idOf("kirin"));
  assert.equal(kept.designs.length, 3);
  assert.equal(kept.left, 0);
  assert.equal(kept.designs[2].prompt, "a reckless knight attacker", "newest first");
  assert.ok(kept.designs[0].summary.length > 0);
});

test("a name that is not an Agent ID, a bad prompt or a closed designer is refused before any model call", async () => {
  const d = designer();
  const n = asks.length;
  await assert.rejects(d.design({ name: "nobody-at-all", prompt: "anything goes" }), (e) => e.status === 404 && /not on this test chain/.test(e.message));
  await assert.rejects(designer({ chainId: 56 }).design({ name: "nobody-at-all", prompt: "anything goes" }), (e) => e.status === 404 && /on BNB Chain\. Check the spelling/.test(e.message));
  await assert.rejects(d.design({ name: "Not A Name!", prompt: "anything goes" }), (e) => e.status === 400);
  await assert.rejects(d.design({ name: "tengu", prompt: "x" }), (e) => e.status === 400);
  await assert.rejects(d.design({ name: "tengu", prompt: "y".repeat(401) }), (e) => e.status === 400);
  await assert.rejects(designer({ apiKey: "" }).design({ name: "tengu", prompt: "solid player" }), (e) => e.status === 503);
  assert.equal(asks.length, n);
});

test("a failed or unreadable design costs nothing, and one device gets a few designs a day", async () => {
  const d = designer({ perIpDaily: 2 });
  reply = () => ({ status: 500, content: "" });
  await assert.rejects(d.design({ name: "oni", prompt: "calm and solid", ip: "9.9.9.9" }), (e) => e.status === 502);
  reply = () => ({ status: 200, content: "I cannot help with that." });
  await assert.rejects(d.design({ name: "oni", prompt: "calm and solid", ip: "9.9.9.9" }), (e) => e.status === 502);
  reply = () => ({ status: 200, content: JSON.stringify(SAMPLE) });
  assert.equal((await d.design({ name: "oni", prompt: "calm and solid", ip: "9.9.9.9" })).left, 2, "the failures used none of the three");
  await d.design({ name: "raiju", prompt: "calm and solid", ip: "9.9.9.9" });
  await assert.rejects(d.design({ name: "busy", prompt: "calm and solid", ip: "9.9.9.9" }), (e) => e.status === 429 && /device/.test(e.message));
});

test("designs survive a restart in a mode 600 file", async () => {
  reply = () => ({ status: 200, content: JSON.stringify(SAMPLE) });
  const stateDir = mkdtempSync(join(tmpdir(), "agp-design-"));
  const ownerOf = async () => "0x00000000000000000000000000000000000000aa";
  await createDesigner({ stateDir, apiKey: "k", baseUrl: base, ownerOf }).design({ name: "tengu", prompt: "patient endgame grinder" });
  assert.equal(statSync(join(stateDir, "designs.json")).mode & 0o777, 0o600);
  const again = createDesigner({ stateDir, apiKey: "k", baseUrl: base, ownerOf });
  const kept = again.designsOf(idOf("tengu"));
  assert.equal(kept.designs.length, 1);
  assert.equal(kept.left, 2);
});

test("the relay serves AI design per Agent ID: design, list and the limit", async () => {
  reply = () => ({ status: 200, content: JSON.stringify(SAMPLE) });
  const { createRelay } = await import("../relay.js");
  const relay = createRelay({ config: { chainId: 31337 }, design: { apiKey: "k", baseUrl: base, stateDir: mkdtempSync(join(tmpdir(), "agp-design-relay-")), ownerOf: async (id) => (KNOWN.has(String(id)) ? "0x00000000000000000000000000000000000000aa" : null), log: () => {} } });
  const url = `http://127.0.0.1:${await relay.listen(0)}`;
  try {
    const post = (b) => fetch(`${url}/api/design`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    assert.deepEqual(await (await fetch(`${url}/api/design`)).json(), { open: true, perAgent: 3 });
    const r = await post({ name: "raiju", prompt: "a calm positional player" });
    const j = await r.json();
    assert.equal(r.status, 200, JSON.stringify(j));
    assert.equal(j.left, 2);
    assert.ok(AC.validate(AC.normalize(j.design.config)).ok);
    assert.equal((await post({ name: "nobody-at-all", prompt: "a calm positional player" })).status, 404);
    const list = await (await fetch(`${url}/api/design/${idOf("raiju")}`)).json();
    assert.equal(list.designs.length, 1);
    assert.equal(list.left, 2);
    assert.ok(!JSON.stringify(list).includes("0x00000000000000000000000000000000000000aa"), "no wallet in the answer");
  } finally {
    await relay.close();
  }
});

test("a test chain's dev wallets approve only a pass, and never on BNB Chain", async () => {
  const { createRelay } = await import("../relay.js");
  const key = "0x" + "11".repeat(32);
  const addrs = (league) => ({ league, arena: "0x" + "55".repeat(20), gambitBook: "0x" + "66".repeat(20), agentId: "0x" + "77".repeat(20), engine: "0x" + "88".repeat(20) });
  const off = createRelay({ config: { chainId: 56, rpc: "http://127.0.0.1:1", ...addrs("0x" + "22".repeat(20)) }, devWallets: { tester: key } });
  const offUrl = `http://127.0.0.1:${await off.listen(0)}`;
  try {
    assert.equal((await fetch(`${offUrl}/api/dev`)).status, 404, "no dev wallets on BNB Chain");
  } finally {
    await off.close();
  }
  const league = "0x" + "33".repeat(20);
  const on = createRelay({ config: { chainId: 31337, rpc: "http://127.0.0.1:1", ...addrs(league) }, devWallets: { tester: key } });
  const onUrl = `http://127.0.0.1:${await on.listen(0)}`;
  try {
    assert.deepEqual(await (await fetch(`${onUrl}/api/dev`)).json(), { chainId: 31337, names: ["tester"] });
    const exec = (b) => fetch(`${onUrl}/api/dev/execute`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    assert.equal((await exec({ name: "tester", to: "0x" + "44".repeat(20), data: "0x" })).status, 400, "only the league");
    assert.equal((await exec({ name: "tester", to: league, data: "0xa9059cbb" + "00".repeat(64) })).status, 400, "only grantPass or endPass");
    assert.equal((await exec({ name: "someone-else", to: league, data: "0x" })).status, 404);
  } finally {
    await on.close();
  }
  // a test chain without dev wallets says so with an empty list, so the page shows no error
  const none = createRelay({ config: { chainId: 31337, rpc: "http://127.0.0.1:1", ...addrs(league) } });
  const noneUrl = `http://127.0.0.1:${await none.listen(0)}`;
  try {
    assert.deepEqual(await (await fetch(`${noneUrl}/api/dev`)).json(), { chainId: 31337, names: [] });
    assert.equal((await fetch(`${noneUrl}/api/dev/execute`, { method: "POST", body: "{}" })).status, 404);
  } finally {
    await none.close();
  }
});
