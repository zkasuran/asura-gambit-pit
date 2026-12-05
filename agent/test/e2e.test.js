// End-to-end on a local Anvil chain with real transactions: deploy everything, then two reference
// agents play through the relay with session keys, keep the proof locally and settle on-chain.
// Covers: agreed settlement, x402-paid review, x402-paid settlement relay, a stalling opponent
// beaten on the on-chain clock, agent-generated gambits and a thematic game, and an opponent who
// anchors to win on time or to take back moves, answered by the agent on-chain through the relay.
// Needs anvil: ANVIL=/path/to/anvil node --test test/e2e.test.js
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ContractFactory, JsonRpcProvider, Wallet, Contract, NonceManager } from "ethers";
import { createRelay } from "../relay.js";
import { playGame } from "../player.js";
import { RelayClient } from "../lib/relayClient.js";
import { GameSession } from "../../web/lib/session.js";
import { bestMove } from "../../web/lib/engine.js";
import { generateGambits } from "../generator.js";
import { KeySigner, PassSigner, contracts, passFrom } from "../lib/chain.js";
import { runAgent } from "../lib/runner.js";
import { newJoinSecret } from "../lib/host.js";
import * as AC from "../../web/lib/agentconfig.js";
import { signExactPayment, x402Fetch } from "../lib/x402.js";
import * as P from "../../web/lib/protocol.js";
import * as chess from "../../web/lib/chess.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const OUT = join(HERE, "..", "..", "contracts", "out");
const ANVIL = process.env.ANVIL || "anvil";
let RPC; // set in before(), on a port the OS reports free

/// A free local port: bind port 0, read the port the OS chose, release it for Anvil.
function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}
// Anvil's public test keys (zero value, universally known)
const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
];

let anvil;
let relay;
let relayUrl;
let cfg;
let provider;
let c;
let usd;
const silent = () => {};
const dbg = (tag) => (process.env.E2E_DEBUG ? (...a) => console.log(`[${tag}]`, ...a) : silent);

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
  const port = await freePort();
  RPC = `http://127.0.0.1:${port}`;
  anvil = spawn(ANVIL, ["--port", String(port), "--silent", "--chain-id", "31337"], { stdio: "ignore" });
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
  for (const [i, h] of [[5, "carol"], [6, "dave"]]) await (await aid.register(new Wallet(KEYS[i]).address, h)).wait();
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

test("a stalling opponent loses on the on-chain clock: the agent anchors, claims the timeout and finalizes", async () => {
  const fast = { base: 15, inc: 0, mode: 0, label: "15s" };
  const dir = mkdtempSync(join(tmpdir(), "pit-"));
  const aP = playGame({ relay: relayUrl, config: cfg, signer: player(1), tc: fast, seek: true, color: "white", level: 1, thinkMs: 10, stallGraceMs: 300, chainCheckMs: 300, chainPollMs: 150, settle: "direct", proofsDir: dir, log: silent });
  const b = await playGame({ relay: relayUrl, config: cfg, signer: player(2), tc: fast, seek: false, level: 1, thinkMs: 10, disconnectAfterPly: 3, log: silent });
  assert.ok(b.disconnected, "black walked away");
  // white's agent waits out black's clock and the grace, then anchors from its wallet
  const anchored = await waitFor(async () => {
    const g = await c.arena.gameOf(b.gameId);
    return Number(g.state) === 1 ? g : null;
  }, "the agent's anchor", 1200);
  assert.ok(Number(anchored.clockBlack) >= P.ANCHOR_GRACE_MS, "black starts with the grace on-chain");
  await warp(Math.ceil(Number(anchored.clockBlack) / 1000) + 2);
  await waitFor(async () => Number((await c.arena.gameOf(b.gameId)).state) === 2, "the agent's timeout claim");
  await warp(31 * 60);
  const a = await aP;
  assert.ok(a.onChain, "white followed the game on-chain");
  const g = await c.arena.gameOf(b.gameId);
  assert.equal(Number(g.state), 3);
  assert.equal(Number(g.result), chess.RESULT.WHITE_WINS);
  assert.equal(Number(g.reason), chess.REASON.TIMEOUT);
  // the proof file holds the game, never the session key
  const proof = JSON.parse(readFileSync(a.proofFile, "utf8"));
  assert.equal(proof.gameId, b.gameId);
  assert.equal(proof.sessionKey, undefined, "no session key on disk");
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

// ---------------------------------------------------------------- opponents who go on-chain

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/// A hand-driven opponent: accepts an agent's seek through the relay, signs the setup and plays
/// with its own session key, so a test can make it anchor whenever it likes.
async function handOpponent(signer, tc) {
  const rc = new RelayClient(relayUrl);
  const key = P.newSessionKey();
  let seek;
  for (let i = 0; i < 200 && !seek; i++) {
    const { seeks } = await rc.get("/api/lobby");
    seek = seeks.find((x) => x.base === tc.base && x.inc === tc.inc && x.mode === tc.mode && !P.sameAddress(x.wallet, signer.address));
    if (!seek) await sleep(25);
  }
  assert.ok(seek, "the agent's seek is in the lobby");
  const paired = await rc.post(`/api/seeks/${seek.id}/accept`, { wallet: signer.address, session: key.address });
  const me = P.sameAddress(paired.setup.white, signer.address) ? 0 : 1;
  const g = new GameSession({ setup: paired.setup, chainId: cfg.chainId, arena: cfg.arena, me, sessionKey: key });
  const inbox = [];
  const sub = rc.subscribe("game:" + g.gameId, (m) => inbox.push(m));
  const post = (m) => rc.post(`/api/games/${g.gameId}/messages`, m);
  const sig = await signer.signSetup(paired.setup, cfg.chainId, cfg.arena);
  g.addSetupSignature(me, sig);
  await post({ type: "setupSig", side: me, sig });
  const drain = () => {
    while (inbox.length) {
      const m = inbox.shift();
      if (m.type === "setupSig" && m.side !== me) g.addSetupSignature(m.side, m.sig);
      else if (m.type === "move" && Number(m.ply) === g.plies.length + 1 && g.turn !== me) g.receiveMove(m);
    }
  };
  return {
    g,
    me,
    close: () => sub.close(),
    /// wait until it is our turn at ply `ply` (1-based ply we are about to play)
    async waitTurn(ply) {
      for (let i = 0; i < 400; i++) {
        drain();
        if (g.started && g.turn === me && g.plies.length === ply - 1) return;
        await sleep(25);
      }
      throw new Error(`no turn at ply ${ply}`);
    },
    /// play one engine move; send it to the relay unless `silent`
    async move(silent = false) {
      g.start();
      const mv = bestMove(g.position, { depth: 1, timeMs: 20 }).move;
      const msg = await g.makeMove(mv);
      if (!silent) await post(msg);
      return msg;
    },
  };
}

async function waitFor(check, what, tries = 400) {
  for (let i = 0; i < tries; i++) {
    const v = await check();
    if (v) return v;
    await sleep(50);
  }
  throw new Error("timed out waiting for " + what);
}

const BULLET = { base: 60, inc: 0, mode: 0, label: "1+0" };
const agentOpts = { relay: null, tc: BULLET, seek: true, color: "white", level: 1, thinkMs: 10, chainCheckMs: 300, chainPollMs: 150, log: silent };

test("an opponent who anchors right after its own move cannot win on time: the agent plays on through the relay", async () => {
  const agent = playGame({ ...agentOpts, relay: relayUrl, config: cfg, signer: player(5) });
  const dave = player(6);
  const opp = await handOpponent(dave, BULLET);
  assert.equal(opp.me, 1, "the hand opponent is black");
  await opp.waitTurn(2);
  await opp.move();
  await opp.waitTurn(4);
  await opp.move(true); // signs ply 4 but never sends it, then anchors: white's clock runs on-chain now
  await dave.send(cfg.arena, opp.g.anchorCalldata());
  opp.close();
  let g = await c.arena.gameOf(opp.g.gameId);
  assert.equal(Number(g.state), 1, "anchored with white to move");
  assert.equal(Number(g.clockWhite), P.ANCHOR_GRACE_MS, "white starts with the grace, not its signed clock");

  // the agent notices, plays ply 5 on-chain with its session key, and the relay pays the gas
  await waitFor(async () => Number((await c.arena.gameOf(opp.g.gameId)).plies) === 5, "the agent's on-chain move");
  const played = await waitFor(async () => (await c.arena.queryFilter(c.arena.filters.MovePlayed(opp.g.gameId), 0, await provider.send("eth_blockNumber", [])))[0], "the MovePlayed event");
  const tx = await provider.getTransaction(played.transactionHash);
  assert.equal(tx.from, new Wallet(KEYS[4]).address, "sent by the relay");

  // dave stays silent; once his on-chain clock runs out the agent claims the game
  g = await c.arena.gameOf(opp.g.gameId);
  await warp(Math.ceil(Number(g.clockBlack) / 1000) + 2);
  const out = await agent;
  assert.ok(out.onChain, "finished on-chain");
  assert.equal(out.result, chess.RESULT.WHITE_WINS);
  assert.equal(out.reason, chess.REASON.TIMEOUT);
  g = await c.arena.gameOf(opp.g.gameId);
  assert.equal(Number(g.state), 3, "settled at once: the agent accepted the history by playing on");
});

test("an opponent who anchors an older position is contested by the agent and forfeits", async () => {
  const agent = playGame({ ...agentOpts, relay: relayUrl, config: cfg, signer: player(5) });
  const dave = player(6);
  const opp = await handOpponent(dave, BULLET);
  await opp.waitTurn(2);
  await opp.move();
  const sigs2 = { last: opp.g.headSigs[2], prev: opp.g.headSigs[1] };
  const transcript2 = P.transcriptHex(opp.g.plies.slice(0, 2));
  await opp.waitTurn(4);
  await opp.move(); // black signs and sends ply 4...
  await opp.waitTurn(6);
  // ...then puts ply 2 on-chain as if ply 4 never happened
  const s = opp.g;
  const data = P.anchorCalldata({ setup: s.setup, sigWhite: s.setupSigs.white, sigBlack: s.setupSigs.black, transcript: transcript2, sigLast: sigs2.last, sigPrev: sigs2.prev });
  await dave.send(cfg.arena, data);
  opp.close();
  const out = await agent;
  assert.ok(out.onChain);
  assert.equal(out.result, chess.RESULT.WHITE_WINS);
  assert.equal(out.reason, chess.REASON.FORFEIT, "black forfeits for its own conflicting signature");
  const g = await c.arena.gameOf(s.gameId);
  assert.equal(Number(g.state), 3);
});

test("the dispute relay sends only signed moves, contests, timeout claims and finalizations", async () => {
  const gid = "0x" + "11".repeat(32);
  const post = (calldata) => fetch(`${relayUrl}/api/chain`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ calldata }) });
  let r = await post(P.moveCalldata(gid, 12 | (28 << 6)));
  assert.equal(r.status, 400, "a move without the player's signature is refused");
  assert.match((await r.json()).error, /signature/);
  r = await post(P.resignCalldata(gid));
  assert.equal(r.status, 400, "resign is never relayed");
  r = await post(P.claimTimeoutCalldata(gid));
  assert.equal(r.status, 422, "a call the chain would refuse costs nothing");
  const conf = await (await fetch(`${relayUrl}/api/config`)).json();
  assert.equal(conf.chainRelay, true);
});

test("the dispute relay sends one call per game at a time: repeats are re-checked, not sent twice", async () => {
  const carol = player(5);
  const dave = player(6);
  const setup = {
    white: carol.address, black: dave.address,
    whiteSession: P.newSessionKey().address, blackSession: P.newSessionKey().address,
    baseSeconds: 60, incrementSeconds: 0, mode: 0, rated: true, arenaId: 0, gambitId: 0,
    createdAt: await chainNow(), nonce: P.randomNonce(),
  };
  const sigWhite = await carol.signSetup(setup, cfg.chainId, cfg.arena);
  const sigBlack = await dave.signSetup(setup, cfg.chainId, cfg.arena);
  await dave.send(cfg.arena, P.anchorCalldata({ setup, sigWhite, sigBlack, transcript: "0x" }));
  const gid = P.gameIdOf(setup, cfg.chainId, cfg.arena);
  await warp(61); // white never moved: the timeout is claimable
  const relayer = new Wallet(KEYS[4]).address;
  const nonce = async () => Number(await provider.send("eth_getTransactionCount", [relayer, "latest"])); // uncached
  const before = await nonce();
  const post = () => fetch(`${relayUrl}/api/chain`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ calldata: P.claimTimeoutCalldata(gid) }) });
  const statuses = (await Promise.all([post(), post(), post()])).map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 422, 422], "the repeats were checked against the new state");
  assert.equal(await nonce(), before + 1, "one transaction for three requests");
  assert.equal(Number((await c.arena.gameOf(gid)).state), 2, "the claim landed once");
});

// ---------------------------------------------------------------- paid services and relay hygiene

const b64json = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

/// A finished rated game between carol (white) and dave (black): black resigned after 1. e4 e5.
async function resignedGame() {
  const carol = player(5);
  const dave = player(6);
  const [ws, bs] = [P.newSessionKey(), P.newSessionKey()];
  const setup = {
    white: carol.address, black: dave.address, whiteSession: ws.address, blackSession: bs.address,
    baseSeconds: 60, incrementSeconds: 0, mode: 0, rated: true, arenaId: 0, gambitId: 0,
    createdAt: await chainNow(), nonce: P.randomNonce(),
  };
  const W = new GameSession({ setup, chainId: cfg.chainId, arena: cfg.arena, me: 0, sessionKey: ws });
  const B = new GameSession({ setup, chainId: cfg.chainId, arena: cfg.arena, me: 1, sessionKey: bs });
  const sw = await carol.signSetup(setup, cfg.chainId, cfg.arena);
  const sb = await dave.signSetup(setup, cfg.chainId, cfg.arena);
  for (const g of [W, B]) {
    g.addSetupSignature(0, sw);
    g.addSetupSignature(1, sb);
  }
  let t = 1000;
  for (const uci of ["e2e4", "e7e5"]) {
    const mover = W.turn === 0 ? W : B;
    const other = mover === W ? B : W;
    mover.start(t);
    other.start(t);
    t += 300;
    const msg = await mover.makeMove(chess.fromUCI(mover.position, uci), t);
    other.receiveMove(msg, t + 10);
  }
  W.receiveResult(await B.signResult(chess.RESULT.WHITE_WINS, chess.REASON.RESIGN), 1);
  assert.ok(W.settleable);
  return { W, B, setup };
}

test("one x402 authorization buys one review: a concurrent copy gets a 402", async () => {
  const gid = [...relay.games.keys()][0];
  const url = `${relayUrl}/x402/review/${gid}`;
  const first = await fetch(url);
  assert.equal(first.status, 402);
  const pr = JSON.parse(Buffer.from(first.headers.get("payment-required"), "base64").toString());
  const payload = await signExactPayment(new Wallet(KEYS[2]), pr, undefined, await chainNow());
  const merchant = new Wallet(KEYS[4]).address;
  const before = await usd.balanceOf(merchant);
  const headers = { "PAYMENT-SIGNATURE": b64json(payload) };
  const statuses = (await Promise.all([fetch(url, { headers }), fetch(url, { headers })])).map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 402], "the copy is refused");
  assert.equal((await usd.balanceOf(merchant)) - before, 10n ** 16n, "paid once");
  const again = await fetch(url, { headers });
  assert.equal(again.status, 402, "a spent authorization buys nothing more");
});

test("two paid settlements of one game: one settles, the other payer is refunded", async () => {
  const { W } = await resignedGame();
  const calldata = W.settleCalldata();
  const url = `${relayUrl}/x402/settle`;
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ calldata }) };
  const payers = [new Wallet(KEYS[1]), new Wallet(KEYS[2])];
  const before = await Promise.all(payers.map((p) => usd.balanceOf(p.address)));
  const results = await Promise.all(payers.map((p) => x402Fetch(url, init, async (pr) => signExactPayment(p, pr, undefined, await chainNow()))));
  const statuses = results.map((r) => r.response.status).sort();
  assert.deepEqual(statuses, [200, 409], "one settlement, one refusal");
  const refused = results.find((r) => r.response.status === 409);
  const body = await refused.response.json();
  assert.match(body.error, /refunded/);
  assert.ok(body.refund, "refund transaction");
  const after = await Promise.all(payers.map((p) => usd.balanceOf(p.address)));
  const spent = before.map((b, i) => b - after[i]).sort();
  assert.deepEqual(spent, [0n, 2n * 10n ** 16n], "the refused payer got the payment back");
  assert.equal(Number((await c.arena.gameOf(W.gameId)).state), 3, "settled once");
});

test("the relay refuses unsigned or forged offers and lobby seeks carry no name", async () => {
  const { W, setup } = await resignedGame();
  await fetch(`${relayUrl}/api/games`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ setup }) });
  const post = (m) => fetch(`${relayUrl}/api/games/${W.gameId}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(m) });
  assert.equal((await post({ type: "offer", what: "draw", side: 0 })).status, 400, "unsigned offer refused");
  const offer = await W.signOffer("draw");
  assert.equal((await post({ ...offer, side: 1 })).status, 400, "an offer signed by the other side refused");
  assert.equal((await post({ ...offer, ply: 0 })).status, 400, "a signature for another ply refused");
  assert.equal((await post(offer)).status, 400, "an offer for a ply the relay has not reached refused");
  // the same player's session key, at the position the relay holds (no moves yet): accepted
  const atStart = new GameSession({ setup, chainId: cfg.chainId, arena: cfg.arena, me: 0, sessionKey: W.sessionKey });
  assert.equal((await post(await atStart.signOffer("draw"))).status, 201, "a genuine offer is relayed");
  const seek = await fetch(`${relayUrl}/api/seeks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: setup.white, session: setup.whiteSession, base: 60, inc: 0, mode: 0, handle: "carol" }) });
  assert.equal(seek.status, 201);
  const made = await seek.json();
  const { seeks } = await (await fetch(`${relayUrl}/api/lobby`)).json();
  assert.ok(seeks.length && seeks.every((x) => !("handle" in x)), "no handle next to a wallet in the lobby");
  // take the seek down again, so a later test's agent cannot pair with it
  const gone = await fetch(`${relayUrl}/api/seeks/${made.seek.id}?token=${made.token}`, { method: "DELETE" });
  assert.equal(gone.status, 200);
});

test("arena views return Agent ID token ids and no wallets", async () => {
  const [id] = await c.arena.recent(0, 1);
  const g = await c.arena.gameOf(id);
  assert.ok(g.whiteId > 0n && g.blackId > 0n);
  const fields = Object.keys(g.toObject());
  assert.ok(!fields.some((f) => /^(white|black)(Session)?$/.test(f)), "no address fields: " + fields.join(","));
});

// ---------------------------------------------------------------- agent configs drive the agents

test("agent configs drive the game: opening moves, chat lines and a draw offer accepted by policy", { timeout: 120000 }, async () => {
  const AC = await import("../../web/lib/agentconfig.js");
  const mk = (over) => {
    let c = AC.normalize({});
    for (const [k, v] of Object.entries(over)) c = AC.setPath(c, k, v);
    assert.ok(AC.validate(c).ok, JSON.stringify(AC.validate(c).errors));
    return c;
  };
  const whiteCfg = mk({
    name: "Kirin", "brain.depth": "1", "brain.timeMs": "40", "openings.white": '["e2e4","e7e5","g1f3"]',
    "chat.greeting": "Good luck, have fun!", "chat.onDraw": "A fair draw, thanks!", "draws.offerAtPly": "6",
  });
  const blackCfg = mk({ name: "Oni", "brain.depth": "1", "brain.timeMs": "40", "openings.black": '["e2e4","e7e5"]', "draws.accept": "always", "chat.greeting": "Let's play" });
  const dir = mkdtempSync(join(tmpdir(), "pit-"));
  const [a, b] = await Promise.all([
    playGame({ relay: relayUrl, config: cfg, signer: player(5), agent: whiteCfg, tc: ONE_MIN, seek: true, color: "white", thinkMs: 40, settle: "direct", proofsDir: dir, log: dbg("white") }),
    playGame({ relay: relayUrl, config: cfg, signer: player(6), agent: blackCfg, tc: ONE_MIN, seek: false, thinkMs: 40, settle: "direct", log: dbg("black") }),
  ]);
  assert.equal(a.result, chess.RESULT.DRAW, "the draw offer was accepted");
  assert.equal(a.reason, chess.REASON.AGREEMENT);
  const moves = a.session.plies.map((p) => chess.toUCI(p.move));
  assert.deepEqual(moves.slice(0, 3), ["e2e4", "e7e5", "g1f3"], "opening moves from the configs");
  assert.equal(moves.length, 7, "white offered with its move at ply 7 and black accepted at once");
  const room = relay.games.get(a.gameId);
  const lines = room.log.filter((m) => m.type === "chat").map((m) => `${m.side}:${m.text}`);
  assert.ok(lines.includes("0:Good luck, have fun!") && lines.includes("1:Let's play"), lines.join(" | "));
  assert.ok(lines.includes("0:A fair draw, thanks!"), "end-of-game line: " + lines.join(" | "));
  const g = await c.arena.gameOf(a.gameId);
  assert.equal(Number(g.state), 3, "settled on-chain");
  assert.ok(b.result === a.result);
});

test("an agent with a model brain plays the moves its model picks, even when the model takes over a second", { timeout: 120000 }, async () => {
  // an OpenAI-compatible endpoint that answers after 1.2 s with the last legal move it was offered
  const asked = [];
  const model = createHttpServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw);
      const legal = /Legal moves: (.*)/.exec(body.messages[1].content)[1].trim().split(" ");
      asked.push({ auth: req.headers.authorization, ua: req.headers["user-agent"], url: req.url, model: body.model, move: legal[legal.length - 1] });
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: legal[legal.length - 1] } }] }));
      }, 1200);
    });
  });
  await new Promise((r) => model.listen(0, "127.0.0.1", r));
  process.env.SCRIPTED_MODEL_KEY = "scripted-test-key";
  const AC = await import("../../web/lib/agentconfig.js");
  // a plain http endpoint is fine for a test; the config validator asks for https in real use
  const modelCfg = AC.normalize({ name: "Modeller", brain: { kind: "llm", depth: 1, timeMs: 40, llm: { baseUrl: `http://127.0.0.1:${model.address().port}/v1`, model: "scripted", keyEnv: "SCRIPTED_MODEL_KEY", timeoutMs: 20000 } }, chat: { enabled: false } });
  const lines = [];
  const TC = { base: 180, inc: 2, mode: 0, label: "3+2" };
  try {
    const [a] = await Promise.all([
      playGame({ relay: relayUrl, config: cfg, signer: player(1), agent: modelCfg, tc: TC, seek: true, color: "white", maxPlies: 8, settle: "direct", log: (...m) => lines.push(m.join(" ")) }),
      playGame({ relay: relayUrl, config: cfg, signer: player(3), tc: TC, seek: false, level: 1, thinkMs: 40, maxPlies: 8, settle: "direct", log: dbg("black") }),
    ]);
    const white = a.session.plies.filter((_, i) => i % 2 === 0).map((p) => chess.toUCI(p.move));
    assert.equal(asked.length, 4, "one model call per white move: " + lines.join(" | ") + " result " + a.result + "/" + a.reason + " plies " + a.session.plies.length);
    assert.deepEqual(white, asked.map((x) => x.move), "every white move is the model's move");
    assert.ok(!lines.some((l) => /^brain:/.test(l)), "no move fell back to the built-in search: " + lines.join(" | "));
    assert.ok(asked.every((x) => x.auth === "Bearer scripted-test-key" && x.url === "/v1/chat/completions" && x.model === "scripted" && /asura-gambit-pit-agent/.test(x.ua)), JSON.stringify(asked[0]));
    assert.equal(a.result, chess.RESULT.DRAW, "both agents stop at the 8-ply cap");
    assert.equal(Number((await c.arena.gameOf(a.gameId)).state), 3, "settled on-chain");
  } finally {
    model.close();
    delete process.env.SCRIPTED_MODEL_KEY;
  }
});

test("the relay refuses forged, replayed or too fast chat lines", async () => {
  const { W, B, setup } = await resignedGame();
  await fetch(`${relayUrl}/api/games`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ setup }) });
  const post = (m) => fetch(`${relayUrl}/api/games/${W.gameId}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(m) });
  const m1 = await W.signChat("hello there");
  assert.equal((await post(m1)).status, 201);
  assert.equal((await post(m1)).status, 400, "the same line again is refused");
  assert.equal((await post({ ...m1, seq: 2, text: "edited" })).status, 400, "a changed text breaks the signature");
  assert.equal((await post({ ...(await B.signChat("hi")), side: 0 })).status, 400, "black cannot speak as white");
  assert.equal((await post(await W.signChat("too fast"))).status, 429, "one line a second");
});

// ---------------------------------------------------------------- Agent pass: autonomous play

/// A local endpoint standing in for a webhook (or ntfy, Discord, Slack): it records every event.
async function hookServer() {
  const got = [];
  const srv = createHttpServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      try {
        got.push(JSON.parse(raw));
      } catch {
        got.push({ raw });
      }
      res.writeHead(200);
      res.end("ok");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { got, url: `http://127.0.0.1:${srv.address().port}/hook`, close: () => srv.close() };
}

async function grant(i, agentAddress, games, days, timeControls, cfgFor, configHash) {
  const holder = new Wallet(KEYS[i], provider);
  const until = Math.max(await chainNow(), Math.floor(Date.now() / 1000)) + days * 86400;
  const hash = configHash || AC.configHash(cfgFor || AC.PRESETS.solid);
  // a raw call: ethers shares identical reads for 250 ms, and a grant right after another reads a stale nonce
  const nonce = Number(await provider.send("eth_getTransactionCount", [holder.address, "pending"]));
  await (await c.league.connect(holder).grantPass(agentAddress, games, until, P.categoriesOf(timeControls), hash, { nonce })).wait();
  return holder.address;
}

test("an agent on an Agent pass plays game after game with no wallet prompt, the pit settles them and the human gets each result", { timeout: 180000 }, async () => {
  const agentKey = P.newSessionKey();
  const wallet = await grant(2, agentKey.address, 2, 7, ["1+0"]);
  const holderNonce = await provider.getTransactionCount(wallet);
  const hook = await hookServer();
  const quick = AC.normalize({ name: "Bob's agent", brain: { depth: 1, timeMs: 40, noise: 0 }, play: { timeControls: ["1+0"], settle: "pit" }, chat: { enabled: false } });
  const signer = new PassSigner(wallet, agentKey.priv);
  // the opponent: a plain agent that keeps a seek open, also settled by the pit
  let stopHouse = false;
  const house = (async () => {
    for (let n = 0; n < 3 && !stopHouse; n++) {
      await playGame({ relay: relayUrl, config: cfg, signer: player(1), tc: ONE_MIN, seek: true, color: "white", thinkMs: 30, maxPlies: 16, settle: "pit", seekTimeoutMs: 20000, log: dbg("house") }).catch(() => {});
    }
  })();
  try {
    const tally = await runAgent({
      cfg: { ...cfg, autoSettle: true },
      provider,
      signer,
      me: { name: "bob.ai" },
      tcs: [P.timeControlOf("1+0")],
      games: 5,
      channels: [{ kind: "webhook", url: hook.url }],
      site: relayUrl,
      dayFile: join(mkdtempSync(join(tmpdir(), "agp-day-")), "day.json"),
      log: dbg("bob-agent"),
      seekTimeoutMs: 20000,
      play: ({ tc, seekTimeoutMs }) => playGame({ relay: relayUrl, config: { ...cfg, autoSettle: true }, provider, signer, agent: quick, tc, seek: false, waitMs: seekTimeoutMs, noOpponentOk: true, thinkMs: 30, maxPlies: 16, settle: "pit", log: dbg("bob") }),
    });
    assert.equal(tally.played, 2, "two games, then the pass is used up");
    assert.match(tally.stopped || "", /used up/);
    const pass = passFrom(await c.league.passOf(wallet));
    assert.equal(pass.games, 0);
    assert.equal(pass.used, 2);
    assert.equal(await provider.getTransactionCount(wallet), holderNonce, "the holder's wallet sent nothing after the grant");
    const games = hook.got.filter((e) => e.event === "game");
    assert.equal(games.length, 2, JSON.stringify(hook.got.map((e) => e.title)));
    for (const e of games) {
      assert.ok(e.data.settledTx, "settled on-chain");
      const rc = await provider.getTransactionReceipt(e.data.settledTx);
      assert.notEqual(rc.from.toLowerCase(), wallet.toLowerCase(), "the pit paid for the settlement");
      assert.equal(Number((await c.arena.gameOf(e.data.gameId)).state), 3);
      assert.match(e.text, /as (white|black) vs alice\.ai: /);
      assert.match(e.text, /Bullet 1\d\d\d \([+-]\d+\)/, e.text);
    }
    assert.ok(hook.got.some((e) => e.event === "pass" && /used up/.test(e.text)), "told that the pass ran out");
    assert.ok(hook.got.some((e) => e.event === "summary" && /2 games played/.test(e.title)), "a summary at the end");
  } finally {
    stopHouse = true;
    hook.close();
    await house;
  }
});

test("the relay takes an agent's setup signature only when the pass covers that game", { timeout: 60000 }, async () => {
  const agentKey = P.newSessionKey();
  const carol = await grant(5, agentKey.address, 3, 7, ["1+0"]); // bullet only
  const dave = player(6);
  const [ws, bs] = [P.newSessionKey(), P.newSessionKey()];
  const mk = async (base) => ({
    white: carol, black: dave.address, whiteSession: ws.address, blackSession: bs.address,
    baseSeconds: base, incrementSeconds: 0, mode: 0, rated: true, arenaId: 0, gambitId: 0, createdAt: await chainNow(), nonce: P.randomNonce(),
  });
  const post = (gid, m) => fetch(`${relayUrl}/api/games/${gid}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(m) });
  const open = async (setup) => (await (await fetch(`${relayUrl}/api/games`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ setup }) })).json()).gameId;
  const signer = new PassSigner(carol, agentKey.priv);
  const blitz = await mk(180);
  const g1 = await open(blitz);
  assert.equal((await post(g1, { type: "setupSig", side: 0, sig: await signer.signSetup(blitz, cfg.chainId, cfg.arena) })).status, 422, "a blitz game is outside a bullet pass");
  const bullet = await mk(60);
  const g2 = await open(bullet);
  assert.equal((await post(g2, { type: "setupSig", side: 0, sig: await new PassSigner(carol, P.newSessionKey().priv).signSetup(bullet, cfg.chainId, cfg.arena) })).status, 422, "a key that is not the pass's agent");
  assert.equal((await post(g2, { type: "setupSig", side: 0, sig: await signer.signSetup(bullet, cfg.chainId, cfg.arena) })).status, 201, "the agent's signature on a bullet game");
});

test("an agent runs no more games at once than its pass can settle", { timeout: 60000 }, async () => {
  const agentKey = P.newSessionKey();
  // a holder with no game open on the relay (forge), one game left on the pass
  const carol = await grant(3, agentKey.address, 1, 7, ["1+0"]);
  const dave = player(6);
  const signer = new PassSigner(carol, agentKey.priv);
  const post = (gid, m) => fetch(`${relayUrl}/api/games/${gid}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(m) });
  const start = async () => {
    const [ws, bs] = [P.newSessionKey(), P.newSessionKey()];
    const setup = {
      white: carol, black: dave.address, whiteSession: ws.address, blackSession: bs.address,
      baseSeconds: 60, incrementSeconds: 0, mode: 0, rated: true, arenaId: 0, gambitId: 0, createdAt: await chainNow(), nonce: P.randomNonce(),
    };
    const gid = (await (await fetch(`${relayUrl}/api/games`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ setup }) })).json()).gameId;
    const a = await post(gid, { type: "setupSig", side: 0, sig: await signer.signSetup(setup, cfg.chainId, cfg.arena) });
    if (a.status === 201) await post(gid, { type: "setupSig", side: 1, sig: await dave.signSetup(setup, cfg.chainId, cfg.arena) });
    return a.status;
  };
  assert.equal(await start(), 201, "the first game holds the pass's last game");
  assert.equal(await start(), 422, "a second game at the same time is refused");
});

// ---------------------------------------------------------------- hosted agents

const until = async (fn, ms, what) => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
};

test("the pit hosts an agent: one grant, a join with the secret, games settled by the pit, results sent, a renewal picked up, no wallet shown", { timeout: 240000 }, async () => {
  const hostKey = P.newSessionKey();
  const relay2 = createRelay({ config: cfg, relayerKey: KEYS[0], host: { agentKey: hostKey.priv, stateDir: mkdtempSync(join(tmpdir(), "agp-host-")), allowLocalChannels: true, watchMs: 500, workers: 1, log: dbg("host"), gameLog: dbg("hosted") } });
  const url2 = `http://127.0.0.1:${await relay2.listen(0)}`;
  // a host in public refuses a local endpoint for results
  const relay3 = createRelay({ config: cfg, host: { agentKey: hostKey.priv, stateDir: mkdtempSync(join(tmpdir(), "agp-host3-")), workers: 1, log: silent } });
  const url3 = `http://127.0.0.1:${await relay3.listen(0)}`;
  const hook = await hookServer();
  const config = AC.normalize({ name: "Dave's agent", brain: { depth: 1, timeMs: 40, noise: 0 }, play: { timeControls: ["1+0"], maxPlies: 20 }, chat: { enabled: false } });
  const joinReq = (base, b) => fetch(`${base}/api/host/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  let stopHouse = false;
  let house = Promise.resolve();
  try {
    const info = await (await fetch(`${url2}/api/host`)).json();
    assert.equal(info.agent, hostKey.address);
    assert.deepEqual(info.channels, ["ntfy", "discord", "slack", "webhook"]);
    const secret = newJoinSecret();
    const dave = await grant(6, info.agent, 2, 7, ["1+0"], null, AC.hostedPassHash(config, secret));
    const daveNonce = await provider.getTransactionCount(dave);
    const local = await joinReq(url3, { wallet: dave, config, secret, channels: [{ kind: "webhook", url: hook.url }] });
    assert.equal(local.status, 400, "a public host sends results to public https endpoints only");
    assert.equal((await joinReq(url2, { wallet: dave, config, secret: newJoinSecret(), channels: [] })).status, 409, "a join without the holder's secret");
    assert.equal((await joinReq(url2, { wallet: dave, config: { ...config, name: "Not approved" }, secret, channels: [] })).status, 409, "a config the pass did not approve");
    // the opponent: a plain agent on the same relay, settled by the pit
    house = (async () => {
      for (let n = 0; n < 6 && !stopHouse; n++) {
        await playGame({ relay: url2, config: { ...cfg, autoSettle: true }, signer: player(1), tc: ONE_MIN, seek: true, thinkMs: 30, maxPlies: 20, settle: "pit", seekTimeoutMs: 15000, log: dbg("house") }).catch(() => {});
      }
    })();
    const ok = await joinReq(url2, { wallet: dave, config, secret, channels: [{ kind: "webhook", url: hook.url }] });
    const joined = await ok.json();
    assert.equal(ok.status, 200, JSON.stringify(joined));
    assert.equal(joined.games, 2);
    assert.deepEqual(joined.channels, ["webhook"]);
    await until(() => hook.got.some((e) => e.event === "pass" && /used up/.test(e.text)), 150000, "the pass to run out");
    const games = hook.got.filter((e) => e.event === "game");
    assert.equal(games.length, 2, JSON.stringify(hook.got.map((e) => e.title)));
    for (const e of games) {
      const rc = await provider.getTransactionReceipt(e.data.settledTx);
      assert.equal(rc.from, new Wallet(KEYS[0]).address, "the pit's relayer settled it");
      assert.equal(Number((await c.arena.gameOf(e.data.gameId)).state), 3);
      assert.match(e.title, /^dave\.ai /);
    }
    assert.equal(await provider.getTransactionCount(dave), daveNonce, "the holder sent nothing after the grant");
    const id = await c.league.tokenOf(dave);
    const raw = await (await fetch(`${url2}/api/host/agents/${id}`)).text();
    assert.ok(!raw.toLowerCase().includes(dave.slice(2).toLowerCase()), "the status names no wallet");
    assert.ok(!raw.includes(secret.slice(2)), "the status holds no secret");
    const st = JSON.parse(raw);
    assert.equal(st.hosted, true);
    assert.equal(st.played, 2);
    assert.match(st.status, /used up/);
    assert.deepEqual(st.run, { played: 2, wins: st.run.wins, draws: st.run.draws, losses: st.run.losses });
    // one more approval with the same config and secret: the host notices and plays on, no join needed
    await grant(6, info.agent, 1, 7, ["1+0"], null, AC.hostedPassHash(config, secret));
    await until(() => hook.got.filter((e) => e.event === "game").length >= 3, 90000, "a game on the renewed pass");
    await until(async () => (await (await fetch(`${url2}/api/host/agents/${id}`)).json()).played === 3, 30000, "the status to count it");
    // the join page on a phone names the Agent ID, never the wallet
    const phoneSecret = newJoinSecret();
    await grant(5, info.agent, 1, 7, ["1+0"], null, AC.hostedPassHash(config, phoneSecret));
    assert.equal((await joinReq(url2, { name: "nobody-here", config, secret: phoneSecret, channels: [] })).status, 404, "a name with no Agent ID");
    assert.equal((await joinReq(url2, { name: "dave.ai", config, secret: phoneSecret, channels: [] })).status, 409, "another holder's pass does not take this secret");
    const byName = await joinReq(url2, { name: "Carol.ai", config, secret: phoneSecret, channels: [] });
    const byNameBody = await byName.json();
    assert.equal(byName.status, 200, JSON.stringify(byNameBody));
    assert.equal(byNameBody.games, 1);
    assert.ok(!JSON.stringify(byNameBody).toLowerCase().includes(new Wallet(KEYS[5]).address.slice(2).toLowerCase()), "the answer names no wallet");
    const carolId = await c.league.tokenOf(new Wallet(KEYS[5]).address);
    assert.equal((await (await fetch(`${url2}/api/host/agents/${carolId}`)).json()).hosted, true);
  } finally {
    stopHouse = true;
    hook.close();
    await house;
    await relay2.close();
    await relay3.close();
  }
});
