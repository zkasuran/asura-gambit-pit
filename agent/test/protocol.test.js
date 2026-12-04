// Cross-checks the dependency-free browser protocol (web/lib) against ethers v6.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AbiCoder, TypedDataEncoder, Wallet, keccak256 as ek, concat as econcat, solidityPacked, id as eid, Signature } from "ethers";
import * as P from "../../web/lib/protocol.js";
import * as abi from "../../web/lib/abi.js";

const ARENA = "0x1111111111111111111111111111111111111111";
const CHAIN = 56;
const white = Wallet.createRandom();
const black = Wallet.createRandom();
const setup = {
  white: white.address,
  black: black.address,
  whiteSession: Wallet.createRandom().address,
  blackSession: Wallet.createRandom().address,
  baseSeconds: 180,
  incrementSeconds: 2,
  mode: 0,
  rated: true,
  arenaId: 7,
  gambitId: 3,
  createdAt: 1_800_000_000,
  nonce: "123456789012345678901234567890",
};

test("gameId equals the ethers EIP-712 digest of GameSetup", () => {
  const td = P.setupTypedData(setup, CHAIN, ARENA);
  const { EIP712Domain, ...types } = td.types;
  const want = TypedDataEncoder.hash(td.domain, types, td.message);
  assert.equal(P.gameIdOf(setup, CHAIN, ARENA), want);
});

test("MoveHead, GameResult and OnChainMove digests match ethers", () => {
  const gid = P.gameIdOf(setup, CHAIN, ARENA);
  const head = ek("0x1234");
  const domain = { name: "Asura Gambit Pit", version: "1", chainId: CHAIN, verifyingContract: ARENA };
  const hTypes = { MoveHead: [{ name: "gameId", type: "bytes32" }, { name: "ply", type: "uint16" }, { name: "head", type: "bytes32" }] };
  assert.equal(P.headDigest(CHAIN, ARENA, gid, 17, head), TypedDataEncoder.hash(domain, hTypes, { gameId: gid, ply: 17, head }));
  const rTypes = {
    GameResult: [
      { name: "gameId", type: "bytes32" }, { name: "plies", type: "uint16" }, { name: "head", type: "bytes32" },
      { name: "result", type: "uint8" }, { name: "reason", type: "uint8" },
    ],
  };
  assert.equal(
    P.resultDigest(CHAIN, ARENA, gid, 40, head, 1, 2),
    TypedDataEncoder.hash(domain, rTypes, { gameId: gid, plies: 40, head, result: 1, reason: 2 }),
  );
  const mTypes = { OnChainMove: [{ name: "gameId", type: "bytes32" }, { name: "ply", type: "uint16" }, { name: "move", type: "uint16" }] };
  assert.equal(P.onChainMoveDigest(CHAIN, ARENA, gid, 41, 0x0a1c), TypedDataEncoder.hash(domain, mTypes, { gameId: gid, ply: 41, move: 0x0a1c }));
  assert.notEqual(P.onChainMoveDigest(CHAIN, ARENA, gid, 41, 0x0a1c), P.headDigest(CHAIN, ARENA, gid, 41, head), "domain separated from MoveHead");
});

test("wallet typed-data signatures recover and normalise", async () => {
  const td = P.setupTypedData(setup, CHAIN, ARENA);
  const { EIP712Domain, ...types } = td.types;
  const sig = await white.signTypedData(td.domain, types, td.message);
  const gid = P.gameIdOf(setup, CHAIN, ARENA);
  assert.equal(P.recoverAddress(gid, sig), white.address);
  // the Agentic Wallet returns r||s and a separate recovery byte
  const s = Signature.from(sig);
  const rs = s.r.slice(2) + s.s.slice(2);
  assert.equal(P.walletSignature(rs, "0" + s.yParity, gid, white.address).toLowerCase(), sig.toLowerCase());
  assert.throws(() => P.walletSignature(rs, "0" + s.yParity, gid, black.address));
});

test("session keys sign digests that ethers recovers", async () => {
  const k = P.newSessionKey();
  assert.equal(new Wallet(k.priv).address, k.address);
  const d = ek("0xabcdef");
  const sig = await P.signDigest(k.priv, d);
  assert.equal(Signature.from(sig).v >= 27, true);
  const { recoverAddress } = await import("ethers");
  assert.equal(recoverAddress(d, sig), k.address);
  assert.equal(P.recoverAddress(d, sig), k.address);
});

test("head chain matches solidityPacked keccak", () => {
  const gid = P.gameIdOf(setup, CHAIN, ARENA);
  const plies = [{ move: 12 | (28 << 6), clock: 181000 }, { move: 52 | (36 << 6), clock: 180500 }];
  const chain = P.headChain(gid, plies);
  let h = gid;
  for (const p of plies) h = ek(solidityPacked(["bytes32", "uint16", "uint32"], [h, p.move, p.clock]));
  assert.equal(chain[2], h);
  assert.equal(P.transcriptHex(plies), solidityPacked(["uint16", "uint32", "uint16", "uint32"], [plies[0].move, plies[0].clock, plies[1].move, plies[1].clock]));
  assert.deepEqual(P.parseTranscript(P.transcriptHex(plies)), plies);
});

test("ABI codec matches ethers for calls and nested views", () => {
  const coder = AbiCoder.defaultAbiCoder();
  const data = P.settleCalldata({ setup, sigWhite: "0x" + "11".repeat(65), sigBlack: "0x" + "22".repeat(65), transcript: "0x" + "ab".repeat(18), result: 1, reason: 2, resultSigBlack: "0x" + "33".repeat(65) });
  const want = eid(P.SIG.settle).slice(0, 10) + coder.encode(
    [P.SETUP_TUPLE, "bytes", "bytes", "bytes", "uint8", "uint8", "bytes", "bytes"],
    [P.setupValues(setup), "0x" + "11".repeat(65), "0x" + "22".repeat(65), "0x" + "ab".repeat(18), 1, 2, "0x", "0x" + "33".repeat(65)],
  ).slice(2);
  assert.equal(data, want);
  const rowType = "tuple(uint256,string,string,uint32,uint32,uint32,uint16,tuple(uint16,uint16,uint32,uint32,uint32,uint32)[5])[]";
  const rows = [
    [5n, "alice", "style=sharp", 3n, 10n, 7n, 4n, Array.from({ length: 5 }, (_, i) => [1500n + BigInt(i), 1600n, 3n, 2n, 1n, 0n])],
    [9n, "bob", "", 0n, 0n, 0n, 0n, Array.from({ length: 5 }, () => [0n, 0n, 0n, 0n, 0n, 0n])],
  ];
  const encoded = coder.encode([rowType], [rows]);
  assert.equal(abi.encode([rowType], [rows]), encoded);
  const [back] = abi.decode([rowType], encoded);
  assert.equal(back[0][1], "alice");
  assert.equal(back[1][1], "bob");
  assert.equal(back[0][7][4][0], 1504n);
  const signed = coder.encode(["int16", "int16"], [-20, 17]);
  assert.deepEqual(abi.decode(["int16", "int16"], signed), [-20n, 17n]);
});
