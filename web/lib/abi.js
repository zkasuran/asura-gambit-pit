// Minimal Solidity ABI codec for the browser and the agents. No dependencies besides keccak.
// Types: uintN, intN, address, bool, bytesN, bytes, string, T[], T[k], tuple(...) / (...).
import { keccak_256 } from "../vendor/noble/sha3.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

export function hexToBytes(hex) {
  const h = String(hex).replace(/^0x/, "");
  if (h.length % 2) throw new Error("odd hex length");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) {
    const v = parseInt(h.substr(i * 2, 2), 16);
    if (Number.isNaN(v)) throw new Error("bad hex");
    out[i] = v;
  }
  return out;
}

export function bytesToHex(b) {
  let s = "0x";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

export function concat(...parts) {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function keccak256(data) {
  const b = typeof data === "string" ? (data.startsWith("0x") ? hexToBytes(data) : enc.encode(data)) : data;
  return bytesToHex(keccak_256(b));
}

export const utf8 = (s) => enc.encode(s);

export function selector(signature) {
  return keccak256(enc.encode(signature)).slice(0, 10);
}

// ---------------------------------------------------------------- type parsing

function splitTop(s) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.length) out.push(cur);
  return out;
}

export function parseType(t) {
  t = t.trim();
  if (t.endsWith("]")) {
    const i = t.lastIndexOf("[");
    const inner = parseType(t.slice(0, i));
    const len = t.slice(i + 1, -1);
    return { kind: "array", inner, length: len === "" ? null : Number(len) };
  }
  if (t.startsWith("tuple(")) t = t.slice(5);
  if (t.startsWith("(")) {
    if (!t.endsWith(")")) throw new Error("bad tuple " + t);
    const body = t.slice(1, -1);
    return { kind: "tuple", items: body.length ? splitTop(body).map(parseType) : [] };
  }
  return { kind: "base", name: t };
}

function isDynamic(T) {
  if (T.kind === "base") return T.name === "bytes" || T.name === "string";
  if (T.kind === "array") return T.length === null || isDynamic(T.inner);
  return T.items.some(isDynamic);
}

function headSize(T) {
  if (isDynamic(T)) return 32;
  if (T.kind === "array") return T.length * headSize(T.inner);
  if (T.kind === "tuple") return T.items.reduce((a, x) => a + headSize(x), 0);
  return 32;
}

// ---------------------------------------------------------------- encoding

function word(v) {
  let x = BigInt(v);
  if (x < 0n) x = (1n << 256n) + x;
  if (x < 0n || x >= 1n << 256n) throw new Error("value out of range");
  return hexToBytes(x.toString(16).padStart(64, "0"));
}

function padRight(b) {
  const n = Math.ceil(b.length / 32) * 32;
  const out = new Uint8Array(n);
  out.set(b);
  return out;
}

function encodeBase(name, v) {
  if (name === "address") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error("bad address " + v);
    return word(BigInt(v));
  }
  if (name === "bool") return word(v ? 1 : 0);
  if (/^uint\d*$/.test(name)) {
    const bits = Number(name.slice(4) || 256);
    const x = BigInt(v);
    if (x < 0n || x >= 1n << BigInt(bits)) throw new Error(`${name} out of range: ${v}`);
    return word(x);
  }
  if (/^int\d*$/.test(name)) {
    const bits = Number(name.slice(3) || 256);
    const x = BigInt(v);
    const lim = 1n << BigInt(bits - 1);
    if (x < -lim || x >= lim) throw new Error(`${name} out of range`);
    return word(x);
  }
  if (/^bytes\d+$/.test(name)) {
    const n = Number(name.slice(5));
    const b = typeof v === "string" ? hexToBytes(v) : v;
    if (b.length !== n) throw new Error(`${name} needs ${n} bytes`);
    return padRight(b);
  }
  if (name === "bytes" || name === "string") {
    const b = name === "string" ? enc.encode(v) : typeof v === "string" ? hexToBytes(v) : v;
    return concat(word(b.length), padRight(b));
  }
  throw new Error("unsupported type " + name);
}

function encodeList(types, values) {
  if (types.length !== values.length) throw new Error("arity mismatch");
  const heads = [];
  const tails = [];
  let headLen = types.reduce((a, T) => a + headSize(T), 0);
  let tailLen = 0;
  types.forEach((T, i) => {
    const e = encodeValue(T, values[i]);
    if (isDynamic(T)) {
      heads.push(word(headLen + tailLen));
      tails.push(e);
      tailLen += e.length;
    } else heads.push(e);
  });
  return concat(...heads, ...tails);
}

function encodeValue(T, v) {
  if (T.kind === "base") return encodeBase(T.name, v);
  if (T.kind === "tuple") {
    const vals = Array.isArray(v) ? v : Object.values(v);
    return encodeList(T.items, vals);
  }
  const items = Array.from(v);
  if (T.length !== null && items.length !== T.length) throw new Error("fixed array length");
  const body = encodeList(items.map(() => T.inner), items);
  return T.length === null ? concat(word(items.length), body) : body;
}

export function encode(types, values) {
  return bytesToHex(encodeList(types.map(parseType), values));
}

export function encodeCall(signature, values) {
  const open = signature.indexOf("(");
  const types = splitTop(signature.slice(open + 1, -1));
  return selector(signature) + encode(types, values).slice(2);
}

// ---------------------------------------------------------------- decoding

function readWord(b, o) {
  if (o + 32 > b.length) throw new Error("abi: out of bounds");
  let x = 0n;
  for (let i = 0; i < 32; i++) x = (x << 8n) | BigInt(b[o + i]);
  return x;
}

function decodeValue(T, b, base, o) {
  if (T.kind === "base") {
    const n = T.name;
    if (n === "bytes" || n === "string") {
      const at = base + Number(readWord(b, o));
      const len = Number(readWord(b, at));
      const raw = b.slice(at + 32, at + 32 + len);
      return n === "string" ? dec.decode(raw) : bytesToHex(raw);
    }
    const w = readWord(b, o);
    if (n === "address") return "0x" + w.toString(16).padStart(40, "0").slice(-40);
    if (n === "bool") return w !== 0n;
    if (/^uint/.test(n)) return w;
    if (/^int/.test(n)) {
      const bits = BigInt(Number(n.slice(3) || 256));
      const x = w & ((1n << bits) - 1n);
      return x >= 1n << (bits - 1n) ? x - (1n << bits) : x;
    }
    if (/^bytes\d+$/.test(n)) return bytesToHex(b.slice(o, o + Number(n.slice(5))));
    throw new Error("unsupported type " + n);
  }
  if (isDynamic(T)) {
    const at = base + Number(readWord(b, o));
    return decodeAt(T, b, at);
  }
  return decodeAt(T, b, o);
}

function decodeAt(T, b, at) {
  if (T.kind === "tuple") return decodeList(T.items, b, at);
  let len = T.length;
  let start = at;
  if (len === null) {
    len = Number(readWord(b, at));
    start = at + 32;
  }
  return decodeList(new Array(len).fill(T.inner), b, start);
}

function decodeList(types, b, base) {
  const out = [];
  let o = base;
  for (const T of types) {
    out.push(decodeValue(T, b, base, o));
    o += headSize(T);
  }
  return out;
}

export function decode(types, hex) {
  const b = hexToBytes(hex);
  return decodeList(types.map(parseType), b, 0);
}
