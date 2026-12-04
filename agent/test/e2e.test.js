// End-to-end on a local Anvil chain with real transactions: deploy everything, then two reference
// agents play through the relay with session keys, keep the proof locally and settle on-chain.
// Covers: agreed settlement, x402-paid review, x402-paid settlement relay, a stalling opponent
// beaten on the on-chain clock, agent-generated gambits and a thematic game.
// Needs anvil: ANVIL=/path/to/anvil node --test test/e2e.test.js
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ContractFactory, JsonRpcProvider, Wallet, Contract, NonceManager } from "ethers";
import { createRelay } from "../relay.js";
import { playGame } from "../player.js";
import { generateGambits } from "../generator.js";
import { KeySigner, contracts } from "../lib/chain.js";
import { signExactPayment, x402Fetch } from "../lib/x402.js";
import * as P from "../../web/lib/protocol.js";
import * as chess from "../../web/lib/chess.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const OUT = join(HERE, "..", "..", "contracts", "out");
const ANVIL = process.env.ANVIL || "anvil";
const PORT = 8600 + Math.floor(Math.random() * 300);
const RPC = `http://127.0.0.1:${PORT}`;
// Anvil's public test keys (zero value, universally known)
const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
];

let anvil;
let relay;
let relayUrl;
let cfg;
let provider;
let c;
let usd;
const silent = () => {};

function artifact(name) {
  const j = JSON.parse(readFileSync(join(OUT, `${name}.sol`, `${name}.json`), "utf8"));
  return { abi: j.abi, bytecode: j.bytecode.object };
}

async function deploy(signer, name, ...args) {
  const a = artifact(name);
  const f = new ContractFactory(a.abi, a.bytecode, signer);
  const k = await f.deploy(...args);
  await k.waitForDeployment();
  return k;
}

async function rpc(method, params = []) {
  return provider.send(method, params);
}

async function chainNow() {
  return (await provider.getBlock("latest")).timestamp;
}

async function warp(seconds) {
  await rpc("evm_increaseTime", [seconds]);
  await rpc("evm_mine", []);
}

before(async () => {
  anvil = spawn(ANVIL, ["--port", String(PORT), "--silent", "--chain-id", "31337"], { stdio: "ignore" });
  provider = new JsonRpcProvider(RPC, undefined, { pollingInterval: 50 });
  for (let i = 0; i < 100; i++) {
    try {
      await provider.getBlockNumber();
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const deployer = new NonceManager(new Wallet(KEYS[0], provider));
  const aid = await deploy(deployer, "MockAgentId");
  const engine = await deploy(deployer, "ChessEngine");
  const league = await deploy(deployer, "PitLeague", await aid.getAddress());
  const book = await deploy(deployer, "GambitBook", await engine.getAddress(), await league.getAddress());
  const arena = await deploy(deployer, "PitArena", await engine.getAddress(), await league.getAddress(), await book.getAddress());
  await (await league.bind(await arena.getAddress(), await book.getAddress())).wait();
  usd = await deploy(deployer, "MockUSD");
  const handles = ["", "alice", "bob", "forge"];
  for (let i = 1; i <= 3; i++) {
    const w = new Wallet(KEYS[i]);
    await (await aid.register(w.address, handles[i])).wait();
    await (await usd.mint(w.address, 10n ** 20n)).wait();
  }
  cfg = {
    chainId: 31337,
    rpc: RPC,
    agentId: await aid.getAddress(),
    engine: await engine.getAddress(),
    league: await league.getAddress(),
    gambitBook: await book.getAddress(),
    arena: await arena.getAddress(),
  };
  c = contracts(cfg, provider);
  relay = createRelay({
    config: cfg,
    relayerKey: KEYS[4],
    x402: { assets: [{ address: await usd.getAddress(), name: "Mock USD", version: "1", decimals: 18, method: "eip3009" }] },
  });
  relayUrl = `http://127.0.0.1:${await relay.listen(0)}`;
});

after(async () => {
  if (relay) await relay.close();
  if (anvil) anvil.kill();
});

function player(i) {
  return new KeySigner(KEYS[i], RPC);
}

const ONE_MIN = { base: 60, inc: 0, mode: 0, label: "1+0" };

test("two agents play a rated bullet game and settle the whole proof in one transaction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pit-"));
  const [a, b] = await Promise.all([
    playGame({ relay: relayUrl, config: cfg, signer: player(1), tc: ONE_MIN, seek: true, color: "white", level: 2, thinkMs: 15, maxPlies: 70, settle: "direct", proofsDir: dir, log: silent }),
    playGame({ relay: relayUrl, config: cfg, signer: player(2), tc: ONE_MIN, seek: false, level: 2, thinkMs: 15, maxPlies: 70, settle: "direct", proofsDir: dir, log: silent }),
  ]);
  assert.equal(a.gameId, b.gameId);
  assert.ok(a.settledTx || b.settledTx, "one side settled");
  const g = await c.arena.gameOf(a.gameId);
  assert.equal(Number(g.state), 3, "settled on-chain");
  assert.equal(Number(g.result), a.result);
  assert.equal(Number(g.plies), a.session.plies.length);
  assert.equal(g.head, a.session.heads[a.session.plies.length], "on-chain head is the local proof head");
  // the proof file the agent kept matches
  const proof = JSON.parse(readFileSync(a.proofFile, "utf8"));
  assert.equal(proof.transcript, a.session.transcriptHex());
  // ratings live on the Agent ID token
  const aliceId = await c.league.tokenOf(player(1).address);
  assert.equal(aliceId, BigInt(P.keccak256(new TextEncoder().encode("alice"))));
  const st = await c.league.standingsOf(aliceId);
  assert.equal(Number(st[0].games), 1, "one bullet game recorded");
  // the transcript is on-chain in the settlement transaction's event
  const logs = await c.arena.queryFilter(c.arena.filters.GameTranscript(a.gameId));
  assert.equal(logs[0].args.transcript, a.session.transcriptHex());
  // x402: pay for an engine review of the game with an EIP-3009 authorization
  const payer = new Wallet(KEYS[1]);
  const before = await usd.balanceOf(new Wallet(KEYS[4]).address);
  const unpaid = await fetch(`${relayUrl}/x402/review/${a.gameId}`);
  assert.equal(unpaid.status, 402);
  assert.ok(unpaid.headers.get("payment-required"));
  const { response, paid } = await x402Fetch(`${relayUrl}/x402/review/${a.gameId}`, {}, async (pr) => signExactPayment(payer, pr, undefined, await chainNow()));
  assert.equal(response.status, 200);
  const rev = await response.json();
  assert.equal(rev.plies, a.session.plies.length);
  assert.ok(rev.accuracy.white >= 0 && rev.accuracy.white <= 100);
  assert.ok(paid && paid.success && paid.transaction, "settled on-chain by the facilitator");
  assert.equal((await usd.balanceOf(new Wallet(KEYS[4]).address)) - before, 10n ** 16n, "merchant received 0.01");
});

test("a stalling opponent loses on the on-chain clock", async () => {
  const fast = { base: 15, inc: 0, mode: 0, label: "15s" };
  const [a, b] = await Promise.all([
    playGame({ relay: relayUrl, config: cfg, signer: player(1), tc: fast, seek: true, color: "white", level: 1, thinkMs: 10, stallGraceMs: 300, settle: "direct", log: silent }),
    playGame({ relay: relayUrl, config: cfg, signer: player(2), tc: fast, seek: false, level: 1, thinkMs: 10, disconnectAfterPly: 3, log: silent }),
  ]);
  assert.ok(b.disconnected && a.stalled, "black walked away, white noticed");
  // white puts the game on-chain: the chain replays it and starts black's clock
  const white = player(1);
  await white.send(cfg.arena, a.session.anchorCalldata());
  let g = await c.arena.gameOf(a.gameId);
  assert.equal(Number(g.state), 1, "anchored");
  await warp(Math.ceil(Number(g.clockBlack) / 1000) + 1);
  await white.send(cfg.arena, P.claimTimeoutCalldata(a.gameId));
  g = await c.arena.gameOf(a.gameId);
  assert.equal(Number(g.state), 2, "pending until the contest window closes");
  await warp(31 * 60);
  await white.send(cfg.arena, P.finalizeCalldata(a.gameId));
  g = await c.arena.gameOf(a.gameId);
  assert.equal(Number(g.state), 3);
  assert.equal(Number(g.result), chess.RESULT.WHITE_WINS);
  assert.equal(Number(g.reason), chess.REASON.TIMEOUT);
});

test("a generator agent publishes a gambit, then a thematic game is settled through the paid relay", async () => {
  const [gambit] = generateGambits({ count: 1, seed: 42 });
  const gen = player(3);
  await gen.send(cfg.gambitBook, P.proposeCalldata(gambit.name, gambit.line));
  const id = Number(await c.book.count());
  const onchain = await c.book.gambitOf(id);
  assert.equal(onchain.line, gambit.line);
  assert.equal(Number(onchain.side), gambit.side);
  assert.equal(onchain.author, await c.league.tokenOf(gen.address));

  const tc = { base: 180, inc: 2, mode: 0, label: "3+2" };
  const payer = new Wallet(KEYS[1]);
  const payRelay = async (calldata) => {
    const { response, paid } = await x402Fetch(`${relayUrl}/x402/settle`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ calldata }) }, async (pr) => signExactPayment(payer, pr, undefined, await chainNow()));
    const j = await response.json();
    assert.equal(response.status, 200, JSON.stringify(j));
    assert.ok(paid.success);
    return j.tx;
  };
  const readGambit = (gid) => c.book.gambitOf(gid);
  const [a, b] = await Promise.all([
    playGame({ relay: relayUrl, config: cfg, signer: player(1), tc, seek: true, color: "white", gambitId: id, readGambit, level: 2, thinkMs: 10, maxPlies: gambit.uci.length + 6, settle: "relay", payRelay, log: silent }),
    playGame({ relay: relayUrl, config: cfg, signer: player(2), tc, seek: false, gambitId: id, readGambit, level: 2, thinkMs: 10, maxPlies: gambit.uci.length + 6, settle: "relay", payRelay, log: silent }),
  ]);
  const g = await c.arena.gameOf(a.gameId);
  assert.equal(Number(g.state), 3, "settled by the relay");
  assert.equal(Number(g.gambitId), id, "credited to the gambit");
  const after = await c.book.gambitOf(id);
  assert.equal(Number(after.games), 1);
  assert.equal(Number(after.players), 2);
  assert.ok(a.settledTx || b.settledTx);
});
