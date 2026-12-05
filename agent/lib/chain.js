// Contract handles and signers for the reference agents.
import { Contract, JsonRpcProvider, NonceManager, Wallet, getAddress } from "ethers";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { SETUP_TUPLE, setupTypedData, walletSignature, gameIdOf } from "../../web/lib/protocol.js";

export const ARENA_ABI = [
  `function settle(${SETUP_TUPLE} s, bytes sigW, bytes sigB, bytes t, uint8 result, uint8 reason, bytes rw, bytes rb)`,
  `function anchor(${SETUP_TUPLE} s, bytes sigW, bytes sigB, bytes t, bytes sigLast, bytes sigPrev, bool drawClaim)`,
  "function move(bytes32 gameId, uint16 mv, bytes sig)",
  "function resign(bytes32 gameId)",
  "function claimTimeout(bytes32 gameId)",
  "function claimDraw(bytes32 gameId, bytes t)",
  "function finalize(bytes32 gameId)",
  "function contest(bytes32 gameId, bytes t, uint16 ply, bytes32 head, bytes sig)",
  `function gameIdOf(${SETUP_TUPLE} s) view returns (bytes32)`,
  "function gameOf(bytes32) view returns (tuple(uint8 state,uint8 result,uint8 reason,uint8 mode,uint8 anchorer,bool accepted,bool rated,uint8 gambitSide,uint16 plies,uint16 anchoredPlies,uint32 baseSeconds,uint32 incrementSeconds,uint32 gambitId,uint64 createdAt,uint64 arenaId,uint64 anchoredAt,uint64 turnStart,uint64 settledAt,uint64 settledBlock,uint32 clockWhite,uint32 clockBlack,int16 whiteDelta,int16 blackDelta,uint256 whiteId,uint256 blackId,bytes32 head,bytes32 anchoredHead,uint256 board,uint256 meta))",
  "function timeLeft(bytes32) view returns (uint256 side, uint256 msLeft)",
  "function settledCount() view returns (uint256)",
  "function recent(uint256 offset, uint256 limit) view returns (bytes32[])",
  "event GameSettled(bytes32 indexed gameId, uint256 indexed whiteId, uint256 indexed blackId, uint8 result, uint8 reason, uint8 category, uint16 plies, int16 whiteDelta, int16 blackDelta, uint16 whiteRating, uint16 blackRating, bytes32 head)",
  "event GameTranscript(bytes32 indexed gameId, bytes transcript)",
  "event GameAnchored(bytes32 indexed gameId, uint8 anchorer, uint16 plies, bytes32 head, uint64 contestUntil)",
  "event MovePlayed(bytes32 indexed gameId, uint16 ply, uint16 move, uint32 clockMs)",
  "event GamePending(bytes32 indexed gameId, uint8 result, uint8 reason, uint64 finalizeAfter)",
];

export const PASS_TUPLE = "tuple(address agent,uint32 games,uint32 used,uint64 expiresAt,uint8 categories,bytes32 config)";

/// A pass as plain numbers: { agent, games, used, expiresAt, categories, config }.
export function passFrom(p) {
  return { agent: p.agent, games: Number(p.games), used: Number(p.used), expiresAt: Number(p.expiresAt), categories: Number(p.categories), config: p.config };
}

export const LEAGUE_ABI = [
  "function register() returns (uint256)",
  "function setCard(string card)",
  "function joinArena(uint64 id)",
  "function createArena(string name, uint64 startsAt, uint64 endsAt, uint32 baseSeconds, uint32 incrementSeconds, uint32 gambitId) returns (uint64)",
  "function tokenOf(address) view returns (uint256)",
  "function playerCount() view returns (uint256)",
  "function standingsOf(uint256 id) view returns (tuple(uint16 rating,uint16 peak,uint32 games,uint32 wins,uint32 draws,uint32 losses)[5])",
  "function profileOf(uint256 id) view returns (tuple(uint64 joinedAt,uint32 games,uint32 wins,uint32 badges,uint16 streak,uint16 bestStreak,uint8 categories,uint8 arenasJoined,string handle,string card))",
  "function arenaCount() view returns (uint64)",
  "function grantPass(address agent, uint32 games, uint64 expiresAt, uint8 categories, bytes32 config) returns (uint256)",
  "function endPass()",
  `function passOf(address wallet) view returns (${PASS_TUPLE})`,
  `function passOfId(uint256 id) view returns (${PASS_TUPLE})`,
  "function agentUntil(uint256 id, address agent) view returns (uint64)",
];

export const BOOK_ABI = [
  "function propose(string name, bytes line) returns (uint32)",
  "function count() view returns (uint32)",
  "function idOfLine(bytes32) view returns (uint32)",
  "function gambitOf(uint32 id) view returns (tuple(uint256 author,uint64 createdAt,uint8 plies,uint8 side,uint8 deficit,uint32 games,uint32 gambiteerWins,uint32 draws,uint32 gambiteerLosses,uint32 players,string name,bytes line))",
  "event GambitProposed(uint32 indexed id, uint256 indexed author, string name, uint8 side, uint8 deficit, bytes line)",
];

/// Fetch the deployment a relay serves at /api/config.
export async function loadConfig(relay) {
  const r = await fetch(new URL("/api/config", relay));
  if (!r.ok) throw new Error(`relay config: HTTP ${r.status}`);
  return r.json();
}

export function contracts(cfg, runner) {
  return {
    arena: new Contract(cfg.arena, ARENA_ABI, runner),
    league: new Contract(cfg.league, LEAGUE_ABI, runner),
    book: new Contract(cfg.gambitBook, BOOK_ABI, runner),
  };
}

// ---------------------------------------------------------------- signers

/// Development signer with a raw key (local chains and tests only). Never use a funded key.
export class KeySigner {
  constructor(privateKey, rpc) {
    this.provider = new JsonRpcProvider(rpc, undefined, { pollingInterval: 250 });
    this.wallet = new Wallet(privateKey, this.provider);
    this.address = this.wallet.address;
    this.sender = new NonceManager(this.wallet); // local nonce tracking for back-to-back sends
    this.kind = "key";
  }

  async signSetup(setup, chainId, arena) {
    const td = setupTypedData(setup, chainId, arena);
    const { EIP712Domain, ...types } = td.types;
    return this.wallet.signTypedData(td.domain, types, td.message);
  }

  async send(to, data) {
    const tx = await this.sender.sendTransaction({ to, data, value: 0 });
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error(`transaction reverted: ${tx.hash}`);
    return { hash: tx.hash, receipt: rc };
  }
}

/// Signs game setups with the agent key of an Agent pass, in the holder's name. It sends no
/// transactions: under a pass the pit's relay settles every game for free, and only the holder's
/// own wallet can grant, renew or end the pass.
export class PassSigner {
  constructor(wallet, agentKey) {
    this.agent = new Wallet(agentKey);
    this.agentAddress = this.agent.address;
    this.address = getAddress(wallet);
    if (this.address === this.agentAddress) throw new Error("the agent key must not be the wallet");
    this.kind = "pass";
  }

  async signSetup(setup, chainId, arena) {
    const td = setupTypedData(setup, chainId, arena);
    const { EIP712Domain, ...types } = td.types;
    return this.agent.signTypedData(td.domain, types, td.message);
  }

  async send() {
    throw new Error("an agent on a pass sends no transactions: the pit's relay settles its games, and the holder's own wallet grants or ends the pass");
  }
}

function baw(args) {
  const r = spawnSync("baw", [...args, "--json"], { encoding: "utf8" });
  if (r.error) throw new Error("the baw CLI is not installed: npm i -g @binance/agentic-wallet");
  let j;
  try {
    j = JSON.parse(r.stdout);
  } catch {
    throw new Error(`baw: ${r.stderr || r.stdout}`);
  }
  if (!j.success) throw new Error(`baw: ${JSON.stringify(j.error)}`);
  return j.data;
}

/// The address of the Agentic Wallet this machine is signed in to, from `baw wallet address`.
/// The first EVM address in its answer, so a change in the answer's shape does not break it.
export function bawWalletAddress() {
  let data;
  try {
    data = baw(["wallet", "address"]);
  } catch (e) {
    throw new Error(`could not read the Agentic Wallet address (${e.message}). Pass --wallet ADDR`);
  }
  const m = /0x[0-9a-fA-F]{40}/.exec(JSON.stringify(data));
  if (!m) throw new Error("baw wallet address gave no EVM address. Pass --wallet ADDR");
  return getAddress(m[0]);
}

async function confirm(question) {
  if (!process.stdin.isTTY) throw new Error("confirmation needs an interactive terminal: run the command yourself and pass the result");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`${question} Type yes to confirm: `)).trim().toLowerCase();
  rl.close();
  return a === "yes";
}

/// Agentic Wallet signer through the official `baw` CLI. Every signature and every transaction is
/// previewed first (parsed message, simulation, risks), and nothing is executed until the user
/// types "yes". Developer Mode must be on in the Binance App for sign-message and contract-call.
export class BawSigner {
  constructor(wallet, chainId) {
    this.address = wallet;
    this.chainId = Number(chainId);
    this.kind = "baw";
  }

  async signSetup(setup, chainId, arena) {
    const td = setupTypedData(setup, chainId, arena);
    const message = JSON.stringify({ method: "eth_signTypedData_v4", params: [this.address, JSON.stringify(td)] });
    const prev = baw(["sign-message", "preview", "--binanceChainId", String(chainId), "--signType", "EIP712", "--message", message]);
    console.log("\nGame setup to sign (EIP-712):\n", JSON.stringify(td.message, null, 2));
    console.log("Wallet risk check:", JSON.stringify(prev.risks || {}, null, 2));
    if (!(await confirm("Sign this game setup? It authorises one game and moves no funds."))) throw new Error("not confirmed");
    let out = baw(["sign-message", "execute", "--requestId", prev.requestId]);
    while (out.status === "PENDING_CONFIRMATION") {
      console.log("Confirm the signature in the Binance App...");
      await new Promise((r) => setTimeout(r, 4000));
      out = baw(["sign-message", "result", "--order-id", out.orderId]);
    }
    if (out.status !== "COMPLETED") throw new Error(`signature ${out.status}`);
    return walletSignature(out.signature, out.signatureRecovery, gameIdOf(setup, chainId, arena), this.address);
  }

  async send(to, data) {
    const prev = baw(["contract-call", "preview", "--binanceChainId", String(this.chainId), "--from", this.address, "--to", to, "--value", "0", "--inputData", data]);
    console.log("\nTransaction preview:", JSON.stringify({ parsedTx: prev.parsedTx, simulation: prev.simulationResult, risks: prev.risks }, null, 2));
    if (!(await confirm("Send this transaction? Value is 0."))) throw new Error("not confirmed");
    const out = baw(["contract-call", "execute", "--requestId", prev.requestId]);
    if (out.status === "PENDING_CONFIRMATION") console.log("Confirm the transaction in the Binance App.");
    return { hash: out.txHash, status: out.status };
  }
}
