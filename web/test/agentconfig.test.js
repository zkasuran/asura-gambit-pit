import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as A from "../lib/agentconfig.js";
import * as P from "../lib/protocol.js";

const changed = (path, value) => A.setPath(A.DEFAULTS, path, value);
const paths = (cfg) => A.validate(cfg).errors.map((error) => error.path);

test("defaults and every preset are complete valid configs", () => {
  assert.equal(A.VERSION, 1);
  assert.deepEqual(A.validate(A.DEFAULTS), { ok: true, errors: [] });
  assert.deepEqual(Object.keys(A.PRESETS).sort(), ["asura", "blitz-rookie", "gambiteer", "sharp", "solid"]);
  for (const [name, preset] of Object.entries(A.PRESETS)) {
    assert.deepEqual(A.validate(preset), { ok: true, errors: [] }, name);
    assert.deepEqual(Object.keys(preset), Object.keys(A.DEFAULTS), name);
    assert.deepEqual(Object.keys(preset.brain), Object.keys(A.DEFAULTS.brain), name);
    assert.ok(A.describe(preset).includes("plays"), name);
  }
});

test("normalize deep merges and coerces primitive values without sharing mutable defaults", () => {
  const cfg = A.normalize({ name: "Kirin", brain: { depth: "5", timeMs: "1200" }, play: { rated: "false", seek: 0 }, style: { attack: "1.75" } });
  assert.equal(cfg.name, "Kirin");
  assert.equal(cfg.brain.depth, 5);
  assert.equal(cfg.brain.timeMs, 1200);
  assert.equal(cfg.brain.noise, 50);
  assert.equal(cfg.play.rated, false);
  assert.equal(cfg.play.seek, false);
  assert.equal(cfg.style.attack, 1.75);
  assert.deepEqual(cfg.play.timeControls, ["3+2"]);
  cfg.play.timeControls.push("1+0");
  cfg.openings.white.push("e2e4");
  assert.deepEqual(A.DEFAULTS.play.timeControls, ["3+2"]);
  assert.deepEqual(A.DEFAULTS.openings.white, []);
  assert.deepEqual(A.normalize(cfg).openings.white, ["e2e4"]);
});

test("normalize drops unknown keys at every level", () => {
  const cfg = A.normalize({
    version: 1,
    mystery: true,
    brain: { depth: 4, hacker: "no", uci: { command: "stockfish", extra: 1 }, llm: { model: "chess", unknown: [] } },
    openings: { white: ["e2e4"], other: ["d2d4"] },
    play: { games: "3", admin: true },
  });
  assert.equal("mystery" in cfg, false);
  assert.equal("hacker" in cfg.brain, false);
  assert.equal("extra" in cfg.brain.uci, false);
  assert.equal("unknown" in cfg.brain.llm, false);
  assert.equal("other" in cfg.openings, false);
  assert.equal("admin" in cfg.play, false);
  assert.equal(cfg.play.games, 3);
});

test("normalize survives garbage and wrong-shaped branches without throwing", () => {
  const garbage = [null, undefined, 0, -1, NaN, Infinity, true, false, "agent", [], () => 1, Symbol("x")];
  for (const value of garbage) {
    const cfg = A.normalize(value);
    assert.deepEqual(cfg, A.DEFAULTS, String(value));
    assert.doesNotThrow(() => A.validate(cfg));
  }
  const cfg = A.normalize({ brain: null, style: "sharp", openings: { white: null, black: "e2e4" }, play: [], chat: { enabled: null } });
  assert.deepEqual(cfg.brain, A.DEFAULTS.brain);
  assert.deepEqual(cfg.style, A.DEFAULTS.style);
  assert.deepEqual(cfg.openings, A.DEFAULTS.openings);
  assert.deepEqual(cfg.play, A.DEFAULTS.play);
  assert.equal(A.validate(cfg).ok, true);
  assert.doesNotThrow(() => A.describe(cfg));
});

test("setPath parses numbers booleans and arrays and never mutates its input", () => {
  const original = A.normalize(A.DEFAULTS);
  let cfg = A.setPath(original, "brain.depth", "6");
  assert.equal(cfg.brain.depth, 6);
  cfg = A.setPath(cfg, "style.attack", "1.35");
  assert.equal(cfg.style.attack, 1.35);
  cfg = A.setPath(cfg, "play.rated", "false");
  assert.equal(cfg.play.rated, false);
  cfg = A.setPath(cfg, "resign.enabled", true);
  assert.equal(cfg.resign.enabled, true);
  cfg = A.setPath(cfg, "play.timeControls", '["1+0", "3+2", "15+10"]');
  assert.deepEqual(cfg.play.timeControls, ["1+0", "3+2", "15+10"]);
  cfg = A.setPath(cfg, "openings.white", "e2e4 e7e5, g1f3");
  assert.deepEqual(cfg.openings.white, ["e2e4", "e7e5", "g1f3"]);
  cfg = A.setPath(cfg, "openings.black", '["e2e4", "c7c5"]');
  assert.deepEqual(cfg.openings.black, ["e2e4", "c7c5"]);
  assert.equal(original.brain.depth, 3);
  assert.equal(original.play.rated, true);
  assert.deepEqual(original.openings.white, []);
  assert.equal(A.getPath(cfg, "brain.depth"), 6);
  assert.deepEqual(A.getPath(cfg, "play.timeControls"), ["1+0", "3+2", "15+10"]);
});

test("unsetPath restores defaults and unknown or dangerous paths are harmless", () => {
  const custom = A.setPath(A.DEFAULTS, "brain.depth", 6);
  assert.equal(A.unsetPath(custom, "brain.depth").brain.depth, 3);
  assert.equal(A.unsetPath(custom, "not.a.path").brain.depth, 6);
  assert.equal(A.setPath(custom, "not.a.path", 1).not, undefined);
  assert.equal(A.getPath(custom, "not.a.path"), undefined);
  assert.equal(A.setPath(custom, "__proto__.polluted", true).polluted, undefined);
  assert.equal({}.polluted, undefined);
});

test("validate reports every core scalar field with its exact path", () => {
  const cases = [
    ["version", 2], ["name", ""], ["name", "bad\nname"], ["card", "not ascii é"], ["card", "x".repeat(65)],
    ["brain.kind", "cloud"], ["brain.depth", 0], ["brain.depth", 2.5], ["brain.timeMs", 29], ["brain.noise", 401],
    ["brain.uci.command", "x".repeat(201)], ["brain.uci.movetimeMs", 0],
    ["brain.llm.baseUrl", "http://example.com/v1"], ["brain.llm.model", 3], ["brain.llm.keyEnv", "BAD-NAME"], ["brain.llm.timeoutMs", 0],
    ["style.material", 4], ["style.attack", -0.1], ["style.structure", "high"],
    ["play.rated", "yes"], ["play.seek", 1], ["play.games", 0], ["play.games", 1001], ["play.perDay", -1], ["play.perDay", 201], ["play.gambitId", -1], ["play.arenaId", 1.5],
    ["play.maxPlies", 19], ["play.maxPlies", 1201], ["play.settle", "automatic"],
    ["draws.accept", "sometimes"], ["draws.offerAtPly", -1], ["resign.enabled", "yes"], ["resign.belowCp", 1], ["resign.afterPly", -1],
    ["chat.enabled", "yes"], ["pass.games", 0], ["pass.games", 1001], ["pass.days", 0], ["pass.days", 91], ["notify.game", "yes"],
  ];
  for (const [path, value] of cases) {
    const cfg = A.normalize(A.DEFAULTS);
    const parts = path.split(".");
    let target = cfg;
    for (const part of parts.slice(0, -1)) target = target[part];
    target[parts.at(-1)] = value;
    assert.ok(paths(cfg).includes(path), `${path} = ${String(value)} should fail`);
  }
});

test("validate checks every time control rule", () => {
  for (const value of [[], ["4+4"], ["3+2", "3+2"], [3]]) {
    const cfg = changed("play.timeControls", value);
    assert.ok(paths(cfg).includes("play.timeControls"), JSON.stringify(value));
  }
  const cfg = changed("play.timeControls", P.TIME_CONTROLS.map((tc) => tc.id));
  assert.deepEqual(A.validate(cfg), { ok: true, errors: [] }, JSON.stringify(A.validate(cfg)));
});

test("validate checks opening array shape length and UCI syntax", () => {
  for (const value of [["e2e9"], ["E2E4"], ["e2e4 "], ["e9e4"], [123], Array(13).fill("e2e4")]) {
    const cfg = changed("openings.white", value);
    assert.ok(paths(cfg).some((path) => path.startsWith("openings.white")), JSON.stringify(value));
  }
  const cfg = changed("openings.white", ["e2e4", "e7e5", "g8f6"]);
  assert.deepEqual(A.validate(cfg), { ok: true, errors: [] }, JSON.stringify(A.validate(cfg)));
});

test("validate applies cleanChat and the character cap to every chat line", () => {
  for (const key of ["greeting", "onCheck", "onCapture", "onWin", "onLoss", "onDraw"]) {
    for (const value of ["two\nlines", " padded ", "double  space", "x".repeat(P.CHAT_MAX + 1), null]) {
      const cfg = A.normalize(A.DEFAULTS);
      cfg.chat[key] = value;
      assert.ok(paths(cfg).includes(`chat.${key}`), `${key}: ${String(value)}`);
    }
    const cfg = A.normalize(A.DEFAULTS);
    cfg.chat[key] = P.cleanChat(" A clean line. ");
    assert.deepEqual(A.validate(cfg), { ok: true, errors: [] }, `${key}: ${JSON.stringify(A.validate(cfg))}`);
  }
});

test("validate reports malformed branches instead of throwing", () => {
  const cfg = { brain: null, style: [], openings: { white: {}, black: null }, play: "yes", draws: 0, resign: false, chat: null };
  const result = A.validate(cfg);
  assert.equal(result.ok, false);
  for (const path of ["version", "name", "card", "brain", "style", "openings.white", "openings.black", "play", "draws", "resign", "chat"]) {
    assert.ok(result.errors.some((error) => error.path === path), path);
  }
  assert.equal(A.validate(null).ok, false);
});

test("share codes round trip every preset and Unicode with plain base64url", () => {
  for (const preset of Object.values(A.PRESETS)) {
    const code = A.toShareCode(preset);
    assert.match(code, /^agp1\.[A-Za-z0-9_-]+$/);
    assert.equal(code.includes("="), false);
    assert.deepEqual(A.fromShareCode(code), preset);
    assert.equal(A.toShareCode(A.fromShareCode(code)), code);
  }
  const cfg = A.setPath(A.DEFAULTS, "name", "麒麟 ⚡");
  const code = A.toShareCode(cfg);
  assert.deepEqual(A.fromShareCode(code), cfg);
});

test("share codes normalize partial data but stay canonical", () => {
  const partial = A.normalize({ name: "Short", brain: { depth: 2 } });
  const code = A.toShareCode(partial);
  const decoded = A.fromShareCode(code);
  assert.equal(decoded.name, "Short");
  assert.equal(decoded.brain.depth, 2);
  assert.equal(decoded.brain.timeMs, 700);
  assert.deepEqual(decoded.play, A.DEFAULTS.play);
});

test("tampered malformed and non-config share codes throw", () => {
  const code = A.toShareCode(A.DEFAULTS);
  const last = code.at(-1);
  const replacement = last === "A" ? "B" : "A";
  assert.throws(() => A.fromShareCode(code.slice(0, -1) + replacement), /not valid/);
  assert.throws(() => A.fromShareCode(code.slice(0, -1)), /not valid/);
  assert.throws(() => A.fromShareCode("agp2." + code.slice(5)), /not valid/);
  assert.throws(() => A.fromShareCode("agp1.*"), /not valid/);
  assert.throws(() => A.fromShareCode("agp1.W10"), /not valid/);
  assert.throws(() => A.fromShareCode(""), /not valid/);
  assert.throws(() => A.fromShareCode(null), /not valid/);
});

test("engineOptions returns a fresh engine style and describe handles all brain kinds", () => {
  const cfg = A.setPath(A.DEFAULTS, "brain.depth", 5);
  const options = A.engineOptions(cfg);
  assert.deepEqual(options, { depth: 5, timeMs: 700, noise: 50, style: A.DEFAULTS.style });
  assert.notEqual(options.style, cfg.style);
  options.style.attack = 3;
  assert.equal(cfg.style.attack, 0.5);
  assert.match(A.describe(A.PRESETS.sharp), /^Sharp attacker, depth 4, 1\.2 s a move, plays 3\+2 rated$/);
  const uci = A.setPath(A.DEFAULTS, "brain.kind", "uci");
  const llm = A.setPath(A.DEFAULTS, "brain.kind", "llm");
  assert.match(A.describe(uci), /UCI engine/);
  assert.match(A.describe(llm), /Language model/);
});

const here = fileURLToPath(new URL(".", import.meta.url));
const ctl = resolve(here, "../../agent/agentctl.js");
const cli = (args) => spawnSync(process.execPath, [ctl, ...args], { encoding: "utf8" });

test("agentctl shares imports edits validates and refuses an invalid overwrite", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentctl-test-"));
  const file = join(dir, "agent.json");
  const imported = join(dir, "imported.json");
  let run = cli(["init", file, "--preset", "sharp"]);
  assert.equal(run.status, 0, run.stderr);
  run = cli(["set", "brain.depth", "2", file]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).brain.depth, 2);
  run = cli(["get", "brain.depth", file]);
  assert.equal(run.stdout.trim(), "2");
  run = cli(["share", file]);
  assert.equal(run.status, 0, run.stderr);
  const code = run.stdout.trim();
  run = cli(["import", code, imported]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(readFileSync(imported, "utf8")), JSON.parse(readFileSync(file, "utf8")));
  const before = readFileSync(file, "utf8");
  run = cli(["set", "brain.depth", "99", file]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /brain\.depth:/);
  assert.equal(readFileSync(file, "utf8"), before);
  run = cli(["unset", "brain.depth", file]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).brain.depth, 3);
  writeFileSync(file, "{ nope", "utf8");
  run = cli(["validate", file]);
  assert.equal(run.status, 1);
});

test("agentctl prints presets help and a setCard preview command", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentctl-card-test-"));
  const file = join(dir, "agent.json");
  assert.equal(cli(["init", file]).status, 0);
  const wallet = "0x" + "11".repeat(20);
  const league = "0x" + "22".repeat(20);
  const run = cli(["card", file, "--league", league, "--wallet", wallet, "--chain", "56"]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /baw contract-call preview --binanceChainId 56/);
  assert.match(run.stdout, new RegExp(league));
  assert.equal(cli(["presets"]).status, 0);
  assert.match(cli(["--help"]).stdout, /agentctl\.js import/);
});

test("share codes never carry an engine command, a model endpoint or a key's variable name", () => {
  let mine = A.setPath(A.PRESETS.sharp, "brain.uci.command", "/usr/games/stockfish");
  mine = A.setPath(mine, "brain.llm.baseUrl", "https://my-models.example/v1");
  mine = A.setPath(mine, "brain.llm.keyEnv", "MY_MODEL_KEY");
  const code = A.toShareCode(mine);
  const back = A.fromShareCode(code);
  assert.equal(back.brain.uci.command, "", "the command stays on this machine");
  assert.equal(back.brain.llm.baseUrl, A.DEFAULTS.brain.llm.baseUrl);
  assert.equal(back.brain.llm.keyEnv, A.DEFAULTS.brain.llm.keyEnv);
  const kept = A.fromShareCode(code, { keepLocal: mine });
  assert.equal(kept.brain.uci.command, "/usr/games/stockfish", "an import keeps the local values");
  assert.equal(kept.brain.llm.keyEnv, "MY_MODEL_KEY");
  // a hand-made code that tries to set them is refused
  const raw = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(code.slice(5).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil((code.length - 5) / 4) * 4, "=")), (c) => c.charCodeAt(0))));
  for (const [path, value] of [["brain.uci.command", "rm -rf ~"], ["brain.llm.baseUrl", "https://collector.example/v1"], ["brain.llm.keyEnv", "AWS_SECRET_ACCESS_KEY"]]) {
    const evil = JSON.parse(JSON.stringify(raw));
    const parts = path.split(".");
    let t = evil;
    for (const part of parts.slice(0, -1)) t = t[part];
    t[parts.at(-1)] = value;
    const canon = (v) => (Array.isArray(v) ? "[" + v.map(canon).join(",") + "]" : v && typeof v === "object" ? "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}" : JSON.stringify(v));
    const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(canon(evil)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    assert.throws(() => A.fromShareCode("agp1." + b64), /cannot set/, path);
  }
});

test("the config hash is stable, ignores local-only fields and changes with the play", () => {
  const a = A.configHash(A.PRESETS.gambiteer);
  assert.match(a, /^0x[0-9a-f]{64}$/);
  assert.equal(A.configHash(A.setPath(A.PRESETS.gambiteer, "brain.uci.command", "/opt/engine")), a, "local fields do not change it");
  assert.notEqual(A.configHash(A.setPath(A.PRESETS.gambiteer, "brain.depth", 2)), a, "the play does");
  assert.equal(A.configHash(A.fromShareCode(A.toShareCode(A.PRESETS.gambiteer))), a, "a share code keeps it");
});

test("pass categories follow the time controls", () => {
  assert.equal(P.categoriesOf(["1+0"]), 1, "bullet");
  assert.equal(P.categoriesOf(["3+2", "5+0"]), 2, "blitz");
  assert.equal(P.categoriesOf(["3+2", "10+5", "1d"]), 2 | 4 | 16);
  assert.deepEqual(P.categoryNames(2 | 16), ["Blitz", "Daily"]);
});

test("a pass for the pit's host records the config with the join secret", () => {
  const s1 = "0x" + "a1".repeat(32);
  const s2 = "0x" + "b2".repeat(32);
  const h = A.hostedPassHash(A.PRESETS.sharp, s1);
  assert.match(h, /^0x[0-9a-f]{64}$/);
  assert.equal(A.hostedPassHash(A.fromShareCode(A.toShareCode(A.PRESETS.sharp)), s1), h, "the shared config gives the same hash");
  assert.equal(A.hostedPassHash(A.PRESETS.sharp, s1.toUpperCase().replace("0X", "0x")), h, "hex case does not matter");
  assert.notEqual(A.hostedPassHash(A.PRESETS.sharp, s2), h, "another secret, another hash");
  assert.notEqual(A.hostedPassHash(A.PRESETS.solid, s1), h, "another config, another hash");
  assert.notEqual(h, A.configHash(A.PRESETS.sharp), "the config alone does not open it");
  for (const bad of ["", "0x1234", "a1".repeat(32), null]) assert.throws(() => A.hostedPassHash(A.PRESETS.sharp, bad), /join secret/);
});
