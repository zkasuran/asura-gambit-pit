#!/usr/bin/env node
// Gambit generator agent for Asura Gambit Pit.
//
// Searches openings for accepted gambits: one side gives up material, the other takes it, and the
// engine still rates the gambiting side's position as playable (compensation). Each candidate is
// checked with the same rules GambitBook enforces on-chain (legal line, 3 to 16 plies, ending on
// the acceptance with the gambiteer to move, down material whatever it plays next) before it is
// proposed. Proposing is one contract call per gambit, credited
// to the agent's Agent ID.
//
//   node generator.js --relay https://<relay> [--count 3] [--depth 2] [--propose] [--signer baw --wallet <addr>]
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as chess from "../web/lib/chess.js";
import { evaluate, whiteScore } from "../web/lib/engine.js";
import * as P from "../web/lib/protocol.js";
import { keccak256 } from "../web/lib/abi.js";
import { BawSigner, KeySigner, contracts, loadConfig } from "./lib/chain.js";

const VAL = [0, 1, 3, 3, 5, 9, 0, 0];

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/// One of the five best moves by static evaluation, at random, for varied natural openings.
function naturalMove(pos, rand) {
  const scored = chess
    .legalMoves(pos)
    .map((m) => [m, -evaluate(chess.tryMove(pos, m).pos)])
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);
  return scored.length ? scored[Math.floor(rand() * scored.length)][0] : null;
}

/// Moves that leave a piece or pawn capturable for free (an offer).
function offers(pos) {
  const out = [];
  for (const mv of chess.legalMoves(pos)) {
    const next = chess.tryMove(pos, mv).pos;
    const taker = chess.legalMoves(next).find((m) => {
      const victim = next.sq[chess.toOf(m)] & 7;
      if (!victim || victim === 6) return false;
      const after = chess.tryMove(next, m).pos;
      // the capture keeps the material: the offering side cannot win it straight back
      const back = chess.legalMoves(after).some((r) => after.sq[chess.toOf(r)] !== 0 && VAL[after.sq[chess.toOf(r)] & 7] >= VAL[victim]);
      return !back;
    });
    if (taker !== undefined) out.push({ offer: mv, take: taker });
  }
  return out;
}

export function generateGambits({ count = 3, depth = 2, seed = Date.now(), maxTries = 400, minScore = -120, timeMs = 120 } = {}) {
  const rand = rng(seed);
  const found = [];
  const seen = new Set();
  for (let t = 0; t < maxTries && found.length < count; t++) {
    let pos = chess.startPosition();
    const line = [];
    const lead = 1 + Math.floor(rand() * 4); // natural moves before the offer
    for (let i = 0; i < lead; i++) {
      const mv = naturalMove(pos, rand);
      if (mv === null) break;
      line.push(mv);
      pos = chess.tryMove(pos, mv).pos;
    }
    const opts = offers(pos);
    if (!opts.length) continue;
    const pick = opts[Math.floor(rand() * opts.length)];
    const gambiteer = pos.side;
    line.push(pick.offer, pick.take);
    if (line.length < 3 || line.length > 16) continue;
    let o;
    try {
      o = chess.replay(line);
    } catch {
      continue;
    }
    if (!o.hasLegalMove) continue;
    const m = chess.material(o.pos);
    const deficit = gambiteer === 0 ? m.black - m.white : m.white - m.black;
    if (deficit < 1) continue;
    // GambitBook's rule: the gambiteer is to move and no reply wins the material straight back
    if (o.pos.side !== gambiteer || chess.bestReplyBalance(o.pos) >= 0) continue;
    const packed = chess.packMoves(line);
    if (seen.has(packed)) continue;
    seen.add(packed);
    const ev = whiteScore(o.pos, { depth, timeMs });
    const forGambiteer = gambiteer === 0 ? ev : -ev;
    if (forGambiteer < minScore) continue;
    const san = chess.sanLine(line);
    const name = ("Agent Gambit " + san.slice(0, 6).join(" ")).slice(0, 40);
    found.push({ name, line: packed, san, uci: line.map(chess.toUCI), side: gambiteer, deficit, eval: forGambiteer, lineHash: keccak256(packed) });
  }
  return found;
}

// ---------------------------------------------------------------- CLI

function arg(name, def) {
  const i = process.argv.indexOf("--" + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const gambits = generateGambits({ count: Number(arg("count", 3)), depth: Number(arg("depth", 2)), seed: Number(arg("seed", Date.now())) });
  for (const g of gambits) console.log(`${g.name}\n  ${g.san.join(" ")}  (${g.side ? "black" : "white"} down ${g.deficit}, engine ${g.eval} cp for the gambiteer)`);
  if (arg("propose", false)) {
    const relayUrl = arg("relay", "http://127.0.0.1:8787");
    const cfg = await loadConfig(relayUrl);
    const kind = arg("signer", "baw");
    let signer;
    if (kind === "key") {
      if (Number(cfg.chainId) === 56) throw new Error("--signer key is for test chains only");
      signer = new KeySigner(process.env.AGENT_KEY, cfg.rpc);
    } else signer = new BawSigner(arg("wallet"), cfg.chainId);
    const { book } = contracts(cfg, null);
    for (const g of gambits) {
      const data = P.proposeCalldata(g.name, g.line);
      if (kind === "print") console.log(P.bawContractCallCommand(cfg.chainId, arg("wallet"), cfg.gambitBook, data));
      else {
        const sent = await signer.send(cfg.gambitBook, data);
        console.log(`proposed "${g.name}" in ${sent.hash}`);
      }
    }
    void book;
  }
}
