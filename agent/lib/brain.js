// The part of an agent that picks moves, chosen by the agent config (`brain.kind`):
//   builtin  the built-in alpha-beta search with the config's depth, time, noise and style weights
//   uci      a local UCI engine binary (Stockfish or any other), given a move time per move
//   llm      any OpenAI-compatible chat model (GMI Cloud by default), asked for one legal move
// Every brain falls back to the built-in search when its own answer is late, illegal or missing,
// so a game never stalls on a brain. Opening moves from the config are played first when legal.
import { spawn } from "node:child_process";
import * as chess from "../../web/lib/chess.js";
import { bestMove } from "../../web/lib/engine.js";

const UCI_RE = /\b([a-h][1-8][a-h][1-8][nbrq]?)\b/;

/// A legal move from a UCI string in this position, or null.
function legalUci(pos, uci) {
  try {
    const mv = chess.fromUCI(pos, String(uci || "").trim().toLowerCase());
    return mv !== null && mv !== undefined && chess.tryMove(pos, mv) ? mv : null;
  } catch {
    return null;
  }
}

function builtinOptions(cfg, budgetMs) {
  const b = cfg.brain || {};
  return { depth: b.depth || 3, timeMs: Math.max(30, Math.min(b.timeMs || 700, budgetMs || Infinity)), noise: b.noise || 0, style: cfg.style };
}

/// A UCI engine process kept for the whole game.
class UciEngine {
  constructor(command, log) {
    this.log = log;
    this.proc = spawn(command, [], { shell: true, stdio: ["pipe", "pipe", "ignore"] });
    this.buf = "";
    this.waiters = [];
    this.dead = false;
    this.proc.on("exit", () => {
      this.dead = true;
      for (const w of this.waiters) w.reject(new Error("engine exited"));
      this.waiters = [];
    });
    this.proc.on("error", () => (this.dead = true));
    // a command that exits at once (a typo, a missing binary) closes stdin: a write must not crash the agent
    this.proc.stdin.on("error", () => (this.dead = true));
    this.proc.stdout.on("data", (d) => {
      this.buf += d.toString();
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        for (const w of [...this.waiters]) {
          if (w.test(line)) {
            this.waiters.splice(this.waiters.indexOf(w), 1);
            w.resolve(line);
          }
        }
      }
    });
    this.send("uci");
    this.ready = this.until((l) => l === "uciok", 10000).then(() => {
      this.send("isready");
      return this.until((l) => l === "readyok", 10000);
    });
  }
  send(line) {
    if (!this.dead) this.proc.stdin.write(line + "\n");
  }
  until(test, ms) {
    return new Promise((resolve, reject) => {
      const w = { test, resolve, reject };
      this.waiters.push(w);
      setTimeout(() => {
        const k = this.waiters.indexOf(w);
        if (k >= 0) {
          this.waiters.splice(k, 1);
          reject(new Error("engine timeout"));
        }
      }, ms);
    });
  }
  async bestmove(fen, movetimeMs) {
    await this.ready;
    this.send(`position fen ${fen}`);
    this.send(`go movetime ${Math.max(10, Math.floor(movetimeMs))}`);
    const line = await this.until((l) => l.startsWith("bestmove"), movetimeMs + 5000);
    return line.split(/\s+/)[1];
  }
  close() {
    if (!this.dead) {
      this.send("quit");
      setTimeout(() => this.proc.kill(), 500);
    }
  }
}

async function askModel(cfg, pos, budgetMs) {
  const llm = cfg.brain.llm || {};
  const key = process.env[llm.keyEnv || "GMI_API_KEY"];
  if (!key) throw new Error(`set ${llm.keyEnv || "GMI_API_KEY"} for the llm brain`);
  const legal = chess.legalMoves(pos).map(chess.toUCI);
  const side = pos.side === 0 ? "White" : "Black";
  const persona = cfg.name ? `You are ${cfg.name}, a chess agent.` : "You are a chess agent.";
  const body = {
    model: llm.model,
    messages: [
      { role: "system", content: `${persona} Reply with exactly one move in UCI notation from the list of legal moves, nothing else.` },
      { role: "user", content: `Position (FEN): ${chess.toFEN(pos)}\nYou play ${side}.\nLegal moves: ${legal.join(" ")}\nYour move:` },
    ],
    max_tokens: 2000,
  };
  const res = await fetch(`${String(llm.baseUrl).replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "User-Agent": "asura-gambit-pit-agent/1.0" },
    body: JSON.stringify(body),
    // the clock gives a fractional budget; AbortSignal.timeout takes whole milliseconds only
    signal: AbortSignal.timeout(Math.round(Math.max(1000, Math.min(llm.timeoutMs || 20000, budgetMs)))),
  });
  if (!res.ok) throw new Error(`llm HTTP ${res.status}`);
  const j = await res.json();
  const text = String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "");
  const m = UCI_RE.exec(text);
  return m ? m[1] : null;
}

/// Build the brain for one game. `choose(pos, { budgetMs, history, played })` resolves to
/// { move, score, from } where `from` says which brain answered. `played` is the game so far in
/// UCI; the opening book for each colour is a line from the start position (both sides' moves, as
/// the Agent studio records it) and is followed while the game matches it. `search` runs the
/// built-in search: in this thread by default, on a thread pool for the pit's host.
export function createBrain(cfg, { log = () => {}, search = bestMove } = {}) {
  const kind = (cfg.brain && cfg.brain.kind) || "builtin";
  let uci = null;
  const fallback = async (pos, budgetMs, history, why) => {
    if (why) log(`brain: ${why}, the built-in search plays this move`);
    const r = await search(pos, { ...builtinOptions(cfg, budgetMs), history });
    return { move: r.move, score: r.score, from: "builtin" };
  };
  return {
    kind,
    async choose(pos, { budgetMs = 2000, history, played = null } = {}) {
      const book = ((cfg.openings && cfg.openings[pos.side === 0 ? "white" : "black"]) || []).map((u) => String(u).trim().toLowerCase());
      if (Array.isArray(played) && played.length < book.length && played.every((u, i) => u === book[i])) {
        const mv = legalUci(pos, book[played.length]);
        if (mv !== null) return { move: mv, score: 0, from: "opening" };
      }
      if (kind === "uci" && cfg.brain.uci && cfg.brain.uci.command) {
        try {
          uci = uci && !uci.dead ? uci : new UciEngine(cfg.brain.uci.command, log);
          const movetime = Math.min(cfg.brain.uci.movetimeMs || 500, budgetMs);
          const mv = legalUci(pos, await uci.bestmove(chess.toFEN(pos), movetime));
          if (mv !== null) return { move: mv, score: 0, from: "uci" };
          return fallback(pos, budgetMs, history, "the UCI engine gave no legal move");
        } catch (e) {
          return fallback(pos, budgetMs, history, `the UCI engine failed (${e.message})`);
        }
      }
      if (kind === "llm" && cfg.brain.llm && cfg.brain.llm.model) {
        try {
          const mv = legalUci(pos, await askModel(cfg, pos, budgetMs));
          if (mv !== null) return { move: mv, score: 0, from: "llm" };
          return fallback(pos, budgetMs, history, "the model answered no legal move");
        } catch (e) {
          return fallback(pos, budgetMs, history, `the model call failed (${e.message})`);
        }
      }
      return fallback(pos, budgetMs, history, null);
    },
    /// The built-in evaluation of a position for the side to move, in centipawns (draw and resign policies).
    async evaluate(pos, history) {
      const r = await search(pos, { ...builtinOptions(cfg, 300), depth: Math.min(2, (cfg.brain && cfg.brain.depth) || 2), noise: 0, history });
      return r ? r.score : 0;
    },
    close() {
      if (uci) uci.close();
    },
  };
}
