// Asura Gambit Pit game protocol, shared by the browser, the reference agents and the relay.
// Everything here must hash exactly like contracts/src/PitArena.sol.
//
//   gameId  = EIP-712 digest of GameSetup, signed once by each player's Agentic Wallet
//   ply     = move16 ++ clockMs32 (6 bytes); transcript = plies concatenated
//   head_0  = gameId, head_k = keccak256(head_{k-1} ++ ply_k)
//   each move is followed by a MoveHead(gameId, ply, head) signature from the mover's session key
//   a finished game is a GameResult(gameId, plies, head, result, reason) signed by both, or by the loser
//   once a game is anchored, each on-chain move is an OnChainMove(gameId, ply, move) signed by the
//   mover's session key, which anyone (a relay) may send, so the player needs no gas or wallet prompt
import { keccak256, hexToBytes, bytesToHex, concat, encode, encodeCall, decode, utf8 } from "./abi.js";
import * as secp from "../vendor/noble/secp256k1.js";

export const DOMAIN_NAME = "Asura Gambit Pit";
export const DOMAIN_VERSION = "1";
export const SETUP_TYPE =
  "GameSetup(address white,address black,address whiteSession,address blackSession,uint32 baseSeconds,uint32 incrementSeconds,uint8 mode,bool rated,uint64 arenaId,uint32 gambitId,uint64 createdAt,uint256 nonce)";
export const HEAD_TYPE = "MoveHead(bytes32 gameId,uint16 ply,bytes32 head)";
export const RESULT_TYPE = "GameResult(bytes32 gameId,uint16 plies,bytes32 head,uint8 result,uint8 reason)";
export const MOVE_TYPE = "OnChainMove(bytes32 gameId,uint16 ply,uint16 move)";
const DOMAIN_TYPE = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";

export const LIVE = 0;
export const DAILY = 1;

// PitArena timing, mirrored here so clients plan with the chain's numbers
export const ANCHOR_GRACE_MS = 60000; // least time the player to move gets after the other side anchors
export const LIVE_CONTEST = 30 * 60; // seconds
export const DAILY_CONTEST = 2 * 86400; // seconds, plus the time allowed per move

/// Seconds after an anchor during which the other player may contest (PitArena._window).
export const contestWindow = (mode, baseSeconds) => (Number(mode) === LIVE ? LIVE_CONTEST : DAILY_CONTEST + Number(baseSeconds));

const SETUP_FIELDS = [
  ["white", "address"], ["black", "address"], ["whiteSession", "address"], ["blackSession", "address"],
  ["baseSeconds", "uint32"], ["incrementSeconds", "uint32"], ["mode", "uint8"], ["rated", "bool"],
  ["arenaId", "uint64"], ["gambitId", "uint32"], ["createdAt", "uint64"], ["nonce", "uint256"],
];
export const SETUP_TUPLE = "(" + SETUP_FIELDS.map((f) => f[1]).join(",") + ")";
export const setupValues = (s) => SETUP_FIELDS.map(([k]) => s[k]);

// ---------------------------------------------------------------- EIP-712

export function domainSeparator(chainId, arena) {
  return keccak256(
    encode(
      ["bytes32", "bytes32", "bytes32", "uint256", "address"],
      [keccak256(utf8(DOMAIN_TYPE)), keccak256(utf8(DOMAIN_NAME)), keccak256(utf8(DOMAIN_VERSION)), chainId, arena],
    ),
  );
}

function digest(chainId, arena, structHash) {
  return keccak256(concat(new Uint8Array([0x19, 0x01]), hexToBytes(domainSeparator(chainId, arena)), hexToBytes(structHash)));
}

export function setupStructHash(s) {
  return keccak256(encode(["bytes32", ...SETUP_FIELDS.map((f) => f[1])], [keccak256(utf8(SETUP_TYPE)), ...setupValues(s)]));
}

/// The game id, which is also the digest each wallet signs.
export function gameIdOf(s, chainId, arena) {
  return digest(chainId, arena, setupStructHash(s));
}

export function headDigest(chainId, arena, gameId, ply, head) {
  return digest(chainId, arena, keccak256(encode(["bytes32", "bytes32", "uint16", "bytes32"], [keccak256(utf8(HEAD_TYPE)), gameId, ply, head])));
}

/// Digest of an on-chain move in an anchored game. `ply` is the ply the move becomes.
export function onChainMoveDigest(chainId, arena, gameId, ply, move) {
  return digest(chainId, arena, keccak256(encode(["bytes32", "bytes32", "uint16", "uint16"], [keccak256(utf8(MOVE_TYPE)), gameId, ply, move])));
}

export function resultDigest(chainId, arena, gameId, plies, head, result, reason) {
  return digest(
    chainId,
    arena,
    keccak256(encode(["bytes32", "bytes32", "uint16", "bytes32", "uint8", "uint8"], [keccak256(utf8(RESULT_TYPE)), gameId, plies, head, result, reason])),
  );
}

/// eth_signTypedData_v4 payload for the GameSetup, as the Agentic Wallet `sign-message` expects.
export function setupTypedData(s, chainId, arena) {
  return {
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      GameSetup: SETUP_FIELDS.map(([name, type]) => ({ name, type })),
    },
    primaryType: "GameSetup",
    domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: Number(chainId), verifyingContract: arena },
    message: Object.fromEntries(
      SETUP_FIELDS.map(([k, t]) => [k, t === "bool" ? Boolean(s[k]) : t === "address" ? s[k] : String(s[k])]),
    ),
  };
}

/// The command a user's agent runs to sign the setup with the Agentic Wallet. The wallet shows the
/// parsed message and its risks, and the user confirms before `execute`.
export function bawSignPreviewCommand(s, chainId, arena, wallet) {
  const typed = JSON.stringify(setupTypedData(s, chainId, arena));
  const message = JSON.stringify({ method: "eth_signTypedData_v4", params: [wallet, typed] });
  return `baw sign-message preview --binanceChainId ${chainId} --signType EIP712 --message '${message.replace(/'/g, "'\\''")}' --json`;
}

// ---------------------------------------------------------------- transcript

export function plyHex(move, clockMs) {
  if (move < 0 || move > 0x7fff) throw new Error("bad move");
  const c = Math.max(0, Math.min(0xffffffff, Math.floor(clockMs)));
  return move.toString(16).padStart(4, "0") + c.toString(16).padStart(8, "0");
}

export function transcriptHex(plies) {
  return "0x" + plies.map((p) => plyHex(p.move, p.clock)).join("");
}

export function parseTranscript(hex) {
  const h = String(hex).replace(/^0x/, "");
  if (h.length % 12) throw new Error("transcript must be 6 bytes per ply");
  const out = [];
  for (let i = 0; i < h.length; i += 12) out.push({ move: parseInt(h.slice(i, i + 4), 16), clock: parseInt(h.slice(i + 4, i + 12), 16) });
  return out;
}

export function nextHead(head, move, clockMs) {
  return keccak256(concat(hexToBytes(head), hexToBytes(plyHex(move, clockMs))));
}

/// [head_0 .. head_n] for a list of plies.
export function headChain(gameId, plies) {
  const out = [gameId];
  for (const p of plies) out.push(nextHead(out[out.length - 1], p.move, p.clock));
  return out;
}

// ---------------------------------------------------------------- keys and signatures

export function toChecksumAddress(addr) {
  const a = addr.toLowerCase().replace(/^0x/, "");
  const h = keccak256(utf8(a)).slice(2);
  let out = "0x";
  for (let i = 0; i < 40; i++) out += parseInt(h[i], 16) >= 8 ? a[i].toUpperCase() : a[i];
  return out;
}

export function addressOfPublicKey(pub65) {
  return toChecksumAddress("0x" + keccak256(pub65.slice(1)).slice(-40));
}

export function addressOf(privHex) {
  return addressOfPublicKey(secp.getPublicKey(hexToBytes(privHex), false));
}

/// A fresh per-game session key. It can only sign chess messages for one game: it holds no funds,
/// has no allowance and is worthless after the game.
export function newSessionKey() {
  const priv = bytesToHex(secp.utils.randomPrivateKey());
  return { priv, address: addressOf(priv) };
}

export async function signDigest(privHex, digestHex) {
  const sig = await secp.signAsync(hexToBytes(digestHex), hexToBytes(privHex), { lowS: true });
  return bytesToHex(concat(sig.toCompactRawBytes(), new Uint8Array([27 + sig.recovery])));
}

export function recoverAddress(digestHex, sigHex) {
  const b = hexToBytes(sigHex);
  if (b.length !== 65) return null;
  let v = b[64];
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) return null;
  try {
    const sig = secp.Signature.fromCompact(b.slice(0, 64)).addRecoveryBit(v);
    return addressOfPublicKey(sig.recoverPublicKey(hexToBytes(digestHex)).toRawBytes(false));
  } catch {
    return null;
  }
}

export const sameAddress = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/// The low-s form of a 65-byte signature (r, n - s, flipped v). It recovers the same address and
/// is the only form PitArena accepts, so every stored signature goes through here.
export function lowS(sigHex) {
  const h = String(sigHex).replace(/^0x/, "");
  if (h.length !== 130) return "0x" + h;
  const s = BigInt("0x" + h.slice(64, 128));
  if (s <= SECP_N / 2n) return "0x" + h;
  const v = parseInt(h.slice(128, 130), 16);
  const nv = v === 27 || v === 28 ? 55 - v : v ^ 1;
  return "0x" + h.slice(0, 64) + (SECP_N - s).toString(16).padStart(64, "0") + nv.toString(16).padStart(2, "0");
}

/// Turn an Agentic Wallet signature (`signature` hex plus `signatureRecovery`) into the 65-byte
/// r ++ s ++ v form the contract verifies, checking that it recovers to the wallet.
export function walletSignature(signature, recovery, digestHex, wallet) {
  const raw = String(signature).replace(/^0x/, "");
  const candidates = [];
  if (raw.length === 130) candidates.push("0x" + raw);
  if (raw.length >= 128) {
    const rs = raw.slice(0, 128);
    const rec = recovery === undefined || recovery === null ? null : parseInt(String(recovery), 16);
    if (rec === 0 || rec === 1) candidates.push("0x" + rs + (27 + rec).toString(16));
    if (rec === 27 || rec === 28) candidates.push("0x" + rs + rec.toString(16));
    candidates.push("0x" + rs + "1b", "0x" + rs + "1c");
  }
  for (const c of candidates) if (sameAddress(recoverAddress(digestHex, c), wallet)) return lowS(c);
  throw new Error("signature does not recover to the wallet " + wallet);
}

// ---------------------------------------------------------------- offers

/// Digest a session key signs to make an offer (draw, abort, rematch, decline) at a ply, so the
/// relay and the other player can tell a real offer from a forged one. Not an EIP-712 struct: it
/// is the keccak256 of a tagged string, so it cannot collide with a move, a result or a setup.
export function offerDigest(gameId, ply, what) {
  return keccak256(utf8(`Asura Gambit Pit offer|${String(gameId).toLowerCase()}|${Number(ply)}|${what}`));
}

// ---------------------------------------------------------------- chat

export const CHAT_MAX = 280; // characters per message

/// Clean chat text: control characters out, whitespace collapsed, at most CHAT_MAX characters.
export function cleanChat(text) {
  return String(text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, CHAT_MAX);
}

/// Digest a player's session key signs for a chat line. `seq` counts that side's messages from 1,
/// so a line cannot be replayed, moved to the other side or to another game.
export function chatDigest(gameId, side, seq, text) {
  return keccak256(utf8(`Asura Gambit Pit chat|${String(gameId).toLowerCase()}|${Number(side)}|${Number(seq)}|${text}`));
}

// ---------------------------------------------------------------- calldata

export const SIG = {
  settle: `settle(${SETUP_TUPLE},bytes,bytes,bytes,uint8,uint8,bytes,bytes)`,
  anchor: `anchor(${SETUP_TUPLE},bytes,bytes,bytes,bytes,bytes,bool)`,
  move: "move(bytes32,uint16,bytes)",
  resign: "resign(bytes32)",
  claimTimeout: "claimTimeout(bytes32)",
  claimDraw: "claimDraw(bytes32,bytes)",
  finalize: "finalize(bytes32)",
  contest: "contest(bytes32,bytes,uint16,bytes32,bytes)",
  register: "register()",
  setCard: "setCard(string)",
  joinArena: "joinArena(uint64)",
  createArena: "createArena(string,uint64,uint64,uint32,uint32,uint32)",
  propose: "propose(string,bytes)",
  grantPass: "grantPass(address,uint32,uint64,uint8,bytes32)",
  endPass: "endPass()",
};

export const settleCalldata = (p) =>
  encodeCall(SIG.settle, [setupValues(p.setup), p.sigWhite, p.sigBlack, p.transcript, p.result, p.reason, p.resultSigWhite || "0x", p.resultSigBlack || "0x"]);

export const anchorCalldata = (p) =>
  encodeCall(SIG.anchor, [setupValues(p.setup), p.sigWhite, p.sigBlack, p.transcript, p.sigLast || "0x", p.sigPrev || "0x", !!p.claimDraw]);

/// An on-chain move: with a signature anyone may send it, without one the sender must be the mover.
export const moveCalldata = (gameId, mv, sig = "0x") => encodeCall(SIG.move, [gameId, mv, sig]);
export const resignCalldata = (gameId) => encodeCall(SIG.resign, [gameId]);
export const claimTimeoutCalldata = (gameId) => encodeCall(SIG.claimTimeout, [gameId]);
export const finalizeCalldata = (gameId) => encodeCall(SIG.finalize, [gameId]);
export const claimDrawCalldata = (gameId, t) => encodeCall(SIG.claimDraw, [gameId, t]);
export const contestCalldata = (gameId, t, ply, head, sig) => encodeCall(SIG.contest, [gameId, t, ply, head, sig]);
export const proposeCalldata = (name, line) => encodeCall(SIG.propose, [name, line]);
export const joinArenaCalldata = (id) => encodeCall(SIG.joinArena, [id]);
export const registerCalldata = () => encodeCall(SIG.register, []);
export const setCardCalldata = (card) => encodeCall(SIG.setCard, [card]);

// ---------------------------------------------------------------- Agent pass

/// Bit i of a pass's categories allows time category i (0 bullet, 1 blitz, 2 rapid, 3 classical, 4 daily).
export function categoriesOf(timeControlIds) {
  let mask = 0;
  for (const id of timeControlIds || []) {
    const tc = timeControlOf(id);
    if (tc) mask |= 1 << categoryOf(tc.mode, tc.base, tc.inc);
  }
  return mask;
}

export const categoryNames = (mask) => CATEGORIES.filter((_, i) => (Number(mask) >> i) & 1);

/// PitLeague.grantPass: the holder lets `agent` sign up to `games` game setups in its name until
/// `expiresAt` (unix seconds), in the time categories of `categories`. `config` is the agent
/// config's hash (agentconfig.configHash), so anyone can check which config the holder approved.
export const grantPassCalldata = (agent, games, expiresAt, categories, config) =>
  encodeCall(SIG.grantPass, [agent, games, expiresAt, categories, config]);
export const endPassCalldata = () => encodeCall(SIG.endPass, []);

/// Who signed a game setup: the wallet itself or its pass agent.
export const setupSigner = (gameId, sig) => recoverAddress(gameId, sig);

/// True when an Agent pass (as PitLeague.passOf returns it) lets `signer` sign this setup now:
/// the right key, games left beyond `reserved` games already running, before the expiry, in the
/// setup's time category.
export function passCovers(pass, signer, setup, reserved = 0, nowSec = Math.floor(Date.now() / 1000)) {
  if (!pass || !signer || !sameAddress(pass.agent, signer)) return false;
  if (Number(pass.games) <= reserved || Number(setup.createdAt) > Number(pass.expiresAt) || nowSec > Number(pass.expiresAt)) return false;
  return ((Number(pass.categories) >> categoryOf(Number(setup.mode), Number(setup.baseSeconds), Number(setup.incrementSeconds))) & 1) === 1;
}

/// The two-step Agentic Wallet command for a contract call. The wallet simulates it, shows risks,
/// and the user confirms before `execute`. Value is always 0: the pit never takes funds.
export function bawContractCallCommand(chainId, wallet, to, calldata) {
  return `baw contract-call preview --binanceChainId ${chainId} --from ${wallet} --to ${to} --value 0 --inputData ${calldata} --json`;
}

// ---------------------------------------------------------------- time controls

/// The pit's time controls. Category follows base + 40 x increment, like PitLeague.categoryOf.
export const TIME_CONTROLS = [
  { id: "1+0", base: 60, inc: 0, mode: LIVE, label: "1 min" },
  { id: "1+1", base: 60, inc: 1, mode: LIVE, label: "1 | 1" },
  { id: "2+1", base: 120, inc: 1, mode: LIVE, label: "2 | 1" },
  { id: "3+0", base: 180, inc: 0, mode: LIVE, label: "3 min" },
  { id: "3+2", base: 180, inc: 2, mode: LIVE, label: "3 | 2" },
  { id: "5+0", base: 300, inc: 0, mode: LIVE, label: "5 min" },
  { id: "5+3", base: 300, inc: 3, mode: LIVE, label: "5 | 3" },
  { id: "10+0", base: 600, inc: 0, mode: LIVE, label: "10 min" },
  { id: "10+5", base: 600, inc: 5, mode: LIVE, label: "10 | 5" },
  { id: "15+10", base: 900, inc: 10, mode: LIVE, label: "15 | 10" },
  { id: "30+0", base: 1800, inc: 0, mode: LIVE, label: "30 min" },
  { id: "30+20", base: 1800, inc: 20, mode: LIVE, label: "30 | 20" },
  { id: "1d", base: 86400, inc: 0, mode: DAILY, label: "1 day" },
  { id: "3d", base: 259200, inc: 0, mode: DAILY, label: "3 days" },
  { id: "7d", base: 604800, inc: 0, mode: DAILY, label: "7 days" },
];
export const CATEGORIES = ["Bullet", "Blitz", "Rapid", "Classical", "Daily"];

export function categoryOf(mode, base, inc) {
  if (mode === DAILY) return 4;
  const est = base + 40 * inc;
  if (est < 180) return 0;
  if (est < 480) return 1;
  if (est < 1500) return 2;
  return 3;
}

export function timeControlOf(id) {
  return TIME_CONTROLS.find((t) => t.id === id) || null;
}

export function randomNonce() {
  const b = new Uint8Array(32);
  globalThis.crypto.getRandomValues(b);
  return BigInt(bytesToHex(b)).toString();
}

export { decode, encode, encodeCall, keccak256, hexToBytes, bytesToHex };
