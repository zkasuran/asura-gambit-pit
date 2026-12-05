// The commands the join page writes for an agent: a grant to the pit's host carries the config
// and the join secret, the wallet comes from the Agentic Wallet when --wallet is left out, and a
// join without the secret is refused before anything is sent.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Interface } from "ethers";
import * as A from "../../web/lib/agentconfig.js";
import * as P from "../../web/lib/protocol.js";

const CTL = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "agentctl.js");
const HOLDER = "0x976EA74026E726554dB657fA54763abd0C3a0aa9";
const HOST_AGENT = "0x73BC35AE9162283Ba9d86ebfF5F81863868bff51";
const LEAGUE = "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0";
let srv;
let relay;
let onChain = null; // the pass the stand-in chain returns: null means none
const joins = [];
const PASS = "tuple(address,uint32,uint32,uint64,uint8,bytes32)";

before(async () => {
  // a stand-in relay: its config, its host, a join and an RPC that answers passOf
  const { AbiCoder } = await import("ethers");
  srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/config") return res.end(JSON.stringify({ chainId: 31337, league: LEAGUE, rpc: "/rpc" }));
      if (req.url === "/api/host") return res.end(JSON.stringify({ agent: HOST_AGENT, agents: 3, max: 60, brain: { depth: 4, timeMs: 1000 } }));
      if (req.url === "/api/host/join") {
        joins.push(JSON.parse(raw));
        return res.end(JSON.stringify({ agent: HOST_AGENT, games: 25, until: 1900000000, brain: { depth: 4, timeMs: 1000 }, channels: ["ntfy"] }));
      }
      if (req.url === "/rpc") {
        const p = onChain || ["0x0000000000000000000000000000000000000000", 0, 0, 0, 0, "0x" + "00".repeat(32)];
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(raw).id, result: AbiCoder.defaultAbiCoder().encode([PASS], [p]) }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  relay = `http://127.0.0.1:${srv.address().port}`;
});
after(() => srv.close());

function run(args, { cwd, env = {} }) {
  return new Promise((resolveRun) => {
    const p = spawn(process.execPath, [CTL, ...args], { cwd, env: { PATH: process.env.PATH, ...env } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolveRun({ code, out }));
  });
}

async function holderDir() {
  const dir = mkdtempSync(join(tmpdir(), "agp-ctl-"));
  const home = join(dir, "pit");
  const r = await run(["init", "--preset", "sharp"], { cwd: dir, env: { PIT_HOME: home } });
  assert.equal(r.code, 0, r.out);
  return { dir, home };
}

const decodeGrant = (out) => {
  const data = /--inputData (0x[0-9a-f]+)/.exec(out)[1];
  return new Interface(["function grantPass(address,uint32,uint64,uint8,bytes32)"]).decodeFunctionData("grantPass", data);
};

test("a hosted grant names the host's key and records the config with a join secret kept in a mode 600 file", async () => {
  const { dir, home } = await holderDir();
  const r = await run(["pass", "grant", "--hosted", "--wallet", HOLDER, "--relay", relay], { cwd: dir, env: { PIT_HOME: home } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /the pit's host \(agent key 0x73BC/);
  assert.match(r.out, new RegExp(`--from ${HOLDER} --to ${LEAGUE} --value 0`));
  const file = join(home, "hosted.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const secret = JSON.parse(readFileSync(file, "utf8"))[HOLDER.toLowerCase()].secret;
  const cfg = JSON.parse(readFileSync(join(dir, "agent.json"), "utf8"));
  const [agent, games, , categories, config] = decodeGrant(r.out);
  assert.equal(agent, HOST_AGENT);
  assert.equal(Number(games), cfg.pass.games);
  assert.equal(Number(categories), P.categoriesOf(cfg.play.timeControls));
  assert.equal(config, A.hostedPassHash(cfg, secret));
  assert.notEqual(config, A.configHash(cfg), "a plain config hash would let anyone join with the config alone");
  // a renewal keeps the same secret, so the host picks it up without a new join
  const again = await run(["pass", "grant", "--hosted", "--wallet", HOLDER, "--relay", relay], { cwd: dir, env: { PIT_HOME: home } });
  assert.equal(decodeGrant(again.out)[4], config);
});

test("without --wallet the commands act for the Agentic Wallet signed in on this machine", async () => {
  const { dir, home } = await holderDir();
  const bin = join(dir, "bin");
  // a stand-in for the baw CLI: `baw wallet address --json`
  writeFileSync(join(dir, "baw.json"), JSON.stringify({ success: true, data: { addresses: [{ chain: "BSC", address: HOLDER.toLowerCase() }] } }));
  const { mkdirSync } = await import("node:fs");
  mkdirSync(bin);
  writeFileSync(join(bin, "baw"), `#!/bin/sh\n[ "$1 $2" = "wallet address" ] && cat "${join(dir, "baw.json")}" && exit 0\nexit 1\n`);
  chmodSync(join(bin, "baw"), 0o755);
  const r = await run(["pass", "grant", "--relay", relay, "--agent", HOST_AGENT], { cwd: dir, env: { PIT_HOME: home, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`Wallet: ${HOLDER} \\(the Agentic Wallet signed in on this machine\\)`));
  assert.match(r.out, new RegExp(`--from ${HOLDER} `));
});

test("a host join without the join secret stops before anything is sent", async () => {
  const { dir, home } = await holderDir();
  const r = await run(["host", "join", "--wallet", HOLDER, "--relay", relay, "--ntfy", "asura-abcdefghij"], { cwd: dir, env: { PIT_HOME: home } });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /No join secret .*pass grant --hosted/);
});

test("start: the first run writes the config and prints the pass, the second joins the pit's host", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agp-start-"));
  const home = join(dir, "pit");
  const args = ["start", "--relay", relay, "--hosted", "--wallet", HOLDER, "--style", "sharp", "--clocks", "bullet,daily", "--games", "10", "--days", "7", "--ntfy", "asura-abcdefghij"];
  onChain = null;
  const first = await run(args, { cwd: dir, env: { PIT_HOME: home } });
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /Step 1 of 2/);
  assert.match(first.out, /The pit plays up to 10 rated games \(bullet\)/, "the host plays live clocks only");
  const cfg = JSON.parse(readFileSync(join(dir, "agent.json"), "utf8"));
  assert.deepEqual(cfg.play.timeControls, ["1+0", "2+1"]);
  assert.equal(cfg.pass.games, 10);
  assert.equal(cfg.pass.days, 7);
  assert.equal(cfg.play.settle, "pit");
  const secret = JSON.parse(readFileSync(join(home, "hosted.json"), "utf8"))[HOLDER.toLowerCase()].secret;
  const [agent, games, until, categories, config] = decodeGrant(first.out);
  assert.equal(agent, HOST_AGENT);
  assert.equal(config, A.hostedPassHash(cfg, secret));
  // the user said yes and the agent executed it: the pass is on-chain
  onChain = [HOST_AGENT, games, 0, until, categories, config];
  const second = await run(args, { cwd: dir, env: { PIT_HOME: home } });
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /You are in the pit\. The pit's host plays as your agent/);
  const j = joins.at(-1);
  assert.equal(j.wallet, HOLDER);
  assert.equal(j.secret, secret);
  assert.deepEqual(j.channels, [{ kind: "ntfy", topic: "asura-abcdefghij" }]);
  assert.equal(A.hostedPassHash(j.config, j.secret), config, "the host can check the join against the pass");
});

test("start for the user's own agent makes its key, keeps the results channel and prints the pass for that key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agp-start-own-"));
  const home = join(dir, "pit");
  onChain = null;
  const r = await run(["start", "--relay", relay, "--wallet", HOLDER, "--style", "gambiteer", "--clocks", "rapid", "--ntfy", "asura-abcdefghij"], { cwd: dir, env: { PIT_HOME: home } });
  assert.equal(r.code, 0, r.out);
  const key = JSON.parse(readFileSync(join(home, "agent-key.json"), "utf8"));
  assert.equal(statSync(join(home, "agent-key.json")).mode & 0o777, 0o600);
  assert.equal(decodeGrant(r.out)[0], key.address);
  assert.deepEqual(JSON.parse(readFileSync(join(home, "notify.json"), "utf8")).channels, [{ kind: "ntfy", topic: "asura-abcdefghij", server: "https://ntfy.sh" }]);
  assert.match(r.out, /run this same command again/);
});

const DESIGNED = { name: "Pawn Storm", card: "Pushes pawns at your king", brain: { depth: 3, timeMs: 700, noise: 20 }, style: { attack: 2.2, structure: 0.6 }, openings: { white: ["e2e4", "e7e5", "f2f4"], black: ["d2d4", "d7d5"] }, clocks: ["rapid"], chat: { greeting: "Here come the pawns!" }, why: "Attack first." };

test("design with your own AI: the prompt to paste, then the answer turned into agent.json", async () => {
  const { dir, home } = await holderDir();
  await run(["set", "pass.games", "50"], { cwd: dir, env: { PIT_HOME: home } });
  const p = await run(["design", "--prompt", "a pawn storm maniac"], { cwd: dir, env: { PIT_HOME: home } });
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /Reply with one JSON object/);
  assert.match(p.out, /Design this agent: a pawn storm maniac/);
  // the reply as it comes out of a chat app: prose, a code fence and smart quotes
  writeFileSync(join(dir, "answer.txt"), "Sure! Here is your agent:\n```json\n" + JSON.stringify(DESIGNED).replace(/"Here come the pawns!"/, "\u201cHere come the pawns!\u201d") + "\n```\nHave fun!");
  const r = await run(["design", "--reply", "answer.txt"], { cwd: dir, env: { PIT_HOME: home } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Designed Pawn Storm/);
  const cfg = JSON.parse(readFileSync(join(dir, "agent.json"), "utf8"));
  assert.equal(cfg.name, "Pawn Storm");
  assert.deepEqual(cfg.play.timeControls, ["10+5"]);
  assert.deepEqual(cfg.openings.white, ["e2e4", "e7e5", "f2f4"]);
  assert.equal(cfg.pass.games, 50, "the holder's pass settings stay");
  assert.equal(cfg.chat.greeting, "Here come the pawns!");
});

test("design with your own model: the key comes from the environment and never into the config", async () => {
  let seen = null;
  const model = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      seen = { auth: req.headers.authorization, body: JSON.parse(raw) };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(DESIGNED) } }] }));
    });
  });
  await new Promise((r) => model.listen(0, "127.0.0.1", r));
  try {
    const { dir, home } = await holderDir();
    const base = `http://127.0.0.1:${model.address().port}/v1`;
    const missing = await run(["design", "a pawn storm maniac", "--base-url", base, "--model", "test-model", "--key-env", "MY_TEST_KEY"], { cwd: dir, env: { PIT_HOME: home } });
    assert.notEqual(missing.code, 0);
    assert.match(missing.out, /Set MY_TEST_KEY/);
    const r = await run(["design", "a pawn storm maniac", "--base-url", base, "--model", "test-model", "--key-env", "MY_TEST_KEY"], { cwd: dir, env: { PIT_HOME: home, MY_TEST_KEY: "sk-test-123" } });
    assert.equal(r.code, 0, r.out);
    assert.equal(seen.auth, "Bearer sk-test-123");
    assert.equal(seen.body.model, "test-model");
    assert.match(seen.body.messages[1].content, /a pawn storm maniac/);
    const text = readFileSync(join(dir, "agent.json"), "utf8");
    assert.ok(!text.includes("sk-test-123"), "the key is not in agent.json");
    assert.equal(JSON.parse(text).name, "Pawn Storm");
    const bad = await run(["design", "x y z", "--base-url", "http://example.com/v1", "--model", "m"], { cwd: dir, env: { PIT_HOME: home, GMI_API_KEY: "k" } });
    assert.notEqual(bad.code, 0);
    assert.match(bad.out, /must be https/);
  } finally {
    model.close();
  }
});
