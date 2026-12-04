// Asura Gambit Pit web app. ES module, no build step, strict CSP (script-src 'self').
// All dynamic text goes through textContent. The page never asks for a key or a seed phrase:
// wallet actions are handed to the user's own agent as Agentic Wallet commands to preview and confirm.
import * as chess from "./lib/chess.js";
import * as P from "./lib/protocol.js";
import { GameSession } from "./lib/session.js";
import * as D from "./lib/dispute.js";
import { LEVELS } from "./lib/engine.js";
import { encodeCall } from "./lib/abi.js";
import { Board } from "./ui-board.js";
import { pieceSVG } from "./pieces.js";
import * as data from "./data.js";

const CFG = data.config;
const $ = (id) => document.getElementById(id);
const hasRelay = typeof CFG.relay === "string";
const relayBase = hasRelay ? CFG.relay.replace(/\/$/, "") : "";

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}

function clear(node) {
  node.textContent = "";
  return node;
}

const short = (h, n = 6) => (h ? h.slice(0, n + 2) + "\u2026" + h.slice(-4) : "");

// ---------------------------------------------------------------- theme, nav, router

const root = document.documentElement;
function paintTheme() {
  const dark = root.getAttribute("data-theme") === "dark";
  $("themeLabel").textContent = dark ? "Light" : "Dark";
  $("themeToggle").setAttribute("aria-pressed", dark ? "true" : "false");
}
$("themeToggle").addEventListener("click", () => {
  const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
  root.setAttribute("data-theme", next);
  try {
    localStorage.setItem("theme", next);
  } catch {}
  paintTheme();
});
paintTheme();

const mm = $("mobileMenu");
for (const a of document.querySelectorAll("#tabs a")) mm.appendChild(a.cloneNode(true));
$("hamburger").addEventListener("click", () => {
  const open = mm.classList.toggle("open");
  $("hamburger").setAttribute("aria-expanded", open ? "true" : "false");
});
mm.addEventListener("click", () => mm.classList.remove("open"));

const VIEWS = ["play", "watch", "leaderboard", "gambits", "arenas", "puzzles", "how"];
const loaded = new Set();
function route() {
  const v = (location.hash.match(/^#\/(\w+)/) || [])[1];
  const view = VIEWS.includes(v) ? v : "play";
  for (const name of VIEWS) $("view-" + name).hidden = name !== view;
  for (const a of document.querySelectorAll("nav a, #mobileMenu a")) a.classList.toggle("on", a.dataset.view === view);
  if (!loaded.has(view)) {
    loaded.add(view);
    ({ watch: loadWatch, leaderboard: loadLeaderboard, gambits: loadGambits, arenas: loadArenas, puzzles: loadPuzzles, how: loadHow }[view] || (() => {}))();
  }
}
window.addEventListener("hashchange", route);

async function netStatus() {
  const pill = $("netPill");
  if (!data.live()) {
    pill.textContent = "contracts not deployed";
    return;
  }
  try {
    const id = parseInt(await data.rpc("eth_chainId", []), 16);
    pill.textContent = id === 56 ? "BNB Chain" : id === 97 ? "BNB testnet" : `chain ${id}`;
    pill.classList.add("ok");
  } catch {
    pill.textContent = "chain unreachable";
  }
}

// ---------------------------------------------------------------- shared formatting

const CATS = P.CATEGORIES;
const RESULT_TEXT = { 1: "1-0", 2: "0-1", 3: "\u00BD-\u00BD", 4: "aborted" };
const BADGES = [
  [1 << 0, "Debut", "First game"], [1 << 1, "1st win", "First win"], [1 << 2, "10 wins", "Ten wins"], [1 << 3, "100", "100 games"],
  [1 << 4, "Giant slayer", "Beat an agent rated 200+ higher"], [1 << 5, "Mate", "Delivered checkmate"], [1 << 6, "On fire", "Five wins in a row"],
  [1 << 7, "Marathon", "A game of 150+ plies"], [1 << 8, "Gambiteer", "Won as the gambiting side"], [1 << 9, "All-rounder", "Rated in three time categories"],
  [1 << 10, "1800", "Reached 1800"], [1 << 11, "2000", "Reached 2000"], [1 << 12, "Regular", "Joined three arenas"],
];

function badgeNode(mask) {
  const s = el("span", "badges");
  for (const [bit, icon, title] of BADGES) {
    if (mask & bit) {
      const b = el("span", "badge", icon);
      b.title = title;
      b.setAttribute("aria-label", title);
      s.appendChild(b);
    }
  }
  return s;
}

function tcText(base, inc, mode) {
  if (Number(mode) === P.DAILY) return `${Math.round(base / 86400)} day${base >= 172800 ? "s" : ""} per move`;
  return `${base >= 60 ? base / 60 : base + "s"} + ${inc}`;
}

function fmtClock(ms, daily) {
  if (daily) return "daily";
  if (ms === null || ms === undefined) return "--:--";
  ms = Math.max(0, ms);
  if (ms < 20000) return (ms / 1000).toFixed(1);
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

async function copy(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      const t = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => (btn.textContent = t), 1200);
    }
  } catch {}
}

function download(name, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 1)], { type: "application/json" });
  const a = el("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------------------------------------------------------------- play: setup panel

const state = { mode: "trainer", tc: P.timeControlOf("3+2"), gambits: [], game: null };
const board = new Board($("board"), { onMove: (mv) => onUserMove(mv), canMove: () => !!(state.game && state.game.canMove()) });

function buildTimeControls() {
  const host = clear($("tcGroups"));
  CATS.forEach((cat, ci) => {
    const list = P.TIME_CONTROLS.filter((t) => P.categoryOf(t.mode, t.base, t.inc) === ci);
    if (!list.length) return;
    const g = el("div", "tc-group");
    g.appendChild(el("span", "tc-cat", cat));
    const row = el("div", "tc-row");
    for (const t of list) {
      const b = el("button", "tc", t.label);
      b.type = "button";
      b.setAttribute("aria-pressed", t.id === state.tc.id ? "true" : "false");
      b.addEventListener("click", () => {
        state.tc = t;
        for (const x of host.querySelectorAll(".tc")) x.setAttribute("aria-pressed", "false");
        b.setAttribute("aria-pressed", "true");
      });
      row.appendChild(b);
    }
    g.appendChild(row);
    host.appendChild(g);
  });
}

function buildSetup() {
  buildTimeControls();
  const lv = $("levelSel");
  for (const l of LEVELS) lv.appendChild(Object.assign(el("option", null, `${l.level}. ${l.name}`), { value: String(l.level) }));
  lv.value = "3";
  for (const b of $("modeSeg").querySelectorAll("button")) {
    b.addEventListener("click", () => {
      state.mode = b.dataset.mode;
      for (const x of $("modeSeg").querySelectorAll("button")) x.setAttribute("aria-checked", x === b ? "true" : "false");
      $("trainerOpts").hidden = state.mode !== "trainer";
      $("lobbyOpts").hidden = state.mode !== "lobby";
      $("startHint").textContent = state.mode === "lobby" && !hasRelay ? "The lobby needs a relay. Open the pit from a relay URL, or run agent/relay.js." : "";
    });
  }
  try {
    $("walletIn").value = localStorage.getItem("pit.wallet") || "";
  } catch {}
  $("btnStart").addEventListener("click", () => (state.mode === "trainer" ? startTrainer() : startLobby().catch(showError)));
  $("btnNew").addEventListener("click", () => {
    if (state.game) state.game.stop();
    state.game = null;
    $("setupCard").hidden = false;
    $("signCard").hidden = true;
    setBanner("");
    board.set(chess.startPosition());
    renderMoves([]);
    renderProof();
  });
  $("btnFlip").addEventListener("click", () => {
    board.flip();
    renderStrips();
  });
  $("btnResign").addEventListener("click", () => state.game && state.game.resign().catch(showError));
  $("btnDraw").addEventListener("click", () => state.game && state.game.offerDraw().catch(showError));
  $("btnProof").addEventListener("click", () => state.game && state.game.session && download(`proof-${state.game.session.gameId}.json`, state.game.session.proof()));
  $("btnSettle").addEventListener("click", () => state.game && Promise.resolve(state.game.showSettle()).catch(showError));
  $("btnCopySign").addEventListener("click", (e) => copy($("signCmd").textContent, e.target));
  $("btnSigSubmit").addEventListener("click", () => state.game && state.game.submitSignature && state.game.submitSignature().catch(showError));
}

async function loadGambitOptions() {
  if (!data.live()) return;
  try {
    state.gambits = await data.gambits();
    const sel = $("gambitSel");
    for (const g of state.gambits) sel.appendChild(Object.assign(el("option", null, `${g.name} (#${g.id})`), { value: String(g.id) }));
  } catch {}
}

function setBanner(text, kind) {
  const b = $("gameBanner");
  b.hidden = !text;
  b.textContent = text || "";
  b.className = "banner" + (kind ? " " + kind : "");
}

function showError(e) {
  setBanner(String((e && e.message) || e), "warn");
}

function renderMoves(moves, start = chess.startPosition(), host = $("moveList"), onPick) {
  clear(host);
  const sans = chess.sanLine(moves, start);
  for (let i = 0; i < sans.length; i += 2) {
    const li = el("li");
    li.appendChild(el("span", "mvno", `${i / 2 + 1}.`));
    for (const k of [i, i + 1]) {
      if (k >= sans.length) break;
      const s = el("button", "mv", sans[k]);
      s.type = "button";
      if (onPick) s.addEventListener("click", () => onPick(k + 1));
      else s.disabled = true;
      li.appendChild(s);
    }
    host.appendChild(li);
  }
  host.scrollTop = host.scrollHeight;
}

function renderStrips() {
  const g = state.game;
  // the bottom strip belongs to the side at the bottom of the board: white unless flipped
  const sideAtBottom = board.flipped ? 1 : 0;
  const sideAtTop = 1 - sideAtBottom;
  $("nameBottom").textContent = g ? g.nameOf(sideAtBottom) : "You";
  $("nameTop").textContent = g ? g.nameOf(sideAtTop) : "Opponent";
  const daily = g ? g.daily : false;
  $("clockBottom").textContent = fmtClock(g ? g.clockOf(sideAtBottom) : null, daily);
  $("clockTop").textContent = fmtClock(g ? g.clockOf(sideAtTop) : null, daily);
  const turn = g ? g.turn() : -1;
  $("stripBottom").classList.toggle("turn", turn === sideAtBottom && !(g && g.over));
  $("stripTop").classList.toggle("turn", turn === sideAtTop && !(g && g.over));
  $("clockBottom").classList.toggle("low", !!g && !daily && g.clockOf(sideAtBottom) < 10000);
  $("clockTop").classList.toggle("low", !!g && !daily && g.clockOf(sideAtTop) < 10000);
}

function renderProof() {
  const kv = clear($("proofKv"));
  const g = state.game;
  const s = g && g.session;
  const add = (k, v) => {
    kv.appendChild(el("dt", null, k));
    kv.appendChild(el("dd", "mono", v));
  };
  $("btnProof").disabled = !s;
  $("btnSettle").disabled = !(g && g.canSettle && g.canSettle());
  if (!g) {
    $("proofTag").textContent = "no game";
    $("settleCmd").hidden = true;
    return;
  }
  if (!s) {
    $("proofTag").textContent = "practice";
    add("Mode", "Trainer agent, unrated, kept in this tab");
    add("Plies", String(g.moves.length));
    return;
  }
  $("proofTag").textContent = g.chain ? "on BNB Chain" : s.settleable ? "ready to settle" : s.started ? "signed, in play" : "awaiting signatures";
  add("Game id", short(s.gameId, 8));
  add("Plies", String(s.plies.length));
  add("Head", short(s.heads[s.plies.length], 8));
  add("Setup signatures", `white ${s.setupSigs.white ? "signed" : "pending"}, black ${s.setupSigs.black ? "signed" : "pending"}`);
  add("Move signatures", String(Object.keys(s.headSigs).length));
  add("Result", s.result ? `${RESULT_TEXT[s.result.result]} by ${chess.REASON_TEXT[s.result.reason]}` : "game in progress");
  if (g.chain) {
    const c = g.chain;
    const by = c.anchorer === g.me + 1 ? "you" : "your opponent";
    const n = c.plies - c.anchoredPlies;
    add("On-chain", `${["", "in play", "pending", "settled"][c.state]}. Anchored by ${by} at ply ${c.anchoredPlies}, ${n} ${n === 1 ? "ply" : "plies"} played on-chain`);
  }
  add("Stored", "this browser (localStorage), until settled");
}

// ---------------------------------------------------------------- play: trainer games (practice)

class TrainerGame {
  constructor() {
    this.tc = state.tc;
    this.daily = this.tc.mode === P.DAILY;
    this.level = LEVELS[Number($("levelSel").value) - 1];
    this.style = $("styleSel").value;
    this.user = Math.random() < 0.5 ? 0 : 1;
    this.moves = [];
    this.pos = chess.startPosition();
    this.clocks = [this.tc.base * 1000, this.tc.base * 1000];
    this.turnStart = null;
    this.over = null;
    this.history = new Map([[chess.positionKey(this.pos), 1]]);
    this.session = null;
    this.worker = new Worker(new URL("./bot-worker.js", import.meta.url), { type: "module" });
    this.worker.onmessage = (e) => this.botReply(e.data);
    this.timer = setInterval(() => this.tick(), 100);
    const gid = Number($("gambitSel").value);
    const gb = state.gambits.find((g) => g.id === gid);
    if (gb) for (const mv of chess.unpackMoves(gb.line)) this.apply(mv, false);
  }

  nameOf(side) {
    return side === this.user ? "You" : `Trainer ${this.level.name} (${this.style})`;
  }

  turn() {
    return this.pos.side;
  }

  canMove() {
    return !this.over && this.pos.side === this.user;
  }

  clockOf(side) {
    if (this.daily) return null;
    if (side !== this.pos.side || this.turnStart === null || this.over) return this.clocks[side];
    return this.clocks[side] - (Date.now() - this.turnStart);
  }

  apply(mv, timed = true) {
    const side = this.pos.side;
    if (timed && !this.daily && this.turnStart !== null) {
      this.clocks[side] = this.clocks[side] - (Date.now() - this.turnStart) + this.tc.inc * 1000;
    }
    this.moves.push(mv);
    this.pos = chess.tryMove(this.pos, mv).pos;
    const k = chess.positionKey(this.pos);
    this.history.set(k, (this.history.get(k) || 0) + 1);
    this.turnStart = Date.now();
    const v = chess.judge(chess.replay(this.moves), true);
    if (v) this.finish(v.result, v.reason);
    board.set(this.pos, mv);
    renderMoves(this.moves);
    renderStrips();
    renderProof();
    if (!this.over && this.pos.side !== this.user) this.think();
  }

  think() {
    const left = this.daily ? this.level.timeMs : Math.max(50, Math.min(this.level.timeMs, this.clockOf(this.pos.side) / 30 + this.tc.inc * 700));
    this.worker.postMessage({ id: this.moves.length, pos: this.pos, opts: { depth: this.level.depth, timeMs: left, noise: this.level.noise, style: this.style, history: this.history } });
  }

  botReply(r) {
    if (this.over || r.id !== this.moves.length || r.move === null) return;
    this.lastScore = r.score;
    this.apply(r.move);
  }

  tick() {
    if (this.over || this.daily || this.turnStart === null) return renderStrips();
    const side = this.pos.side;
    if (this.clockOf(side) <= 0) {
      const ins = chess.insufficient(this.pos);
      const winnerCannotMate = side === 0 ? ins.black : ins.white;
      this.clocks[side] = 0;
      if (winnerCannotMate) this.finish(chess.RESULT.DRAW, chess.REASON.TIMEOUT_VS_INSUFFICIENT);
      else this.finish(side === 0 ? chess.RESULT.BLACK_WINS : chess.RESULT.WHITE_WINS, chess.REASON.TIMEOUT);
    }
    renderStrips();
  }

  finish(result, reason) {
    this.over = { result, reason };
    setBanner(`${RESULT_TEXT[result]} by ${chess.REASON_TEXT[reason]}. Practice game, nothing recorded. Rated games are played in the lobby.`);
    $("btnResign").disabled = true;
    $("btnDraw").disabled = true;
    renderStrips();
  }

  async resign() {
    if (this.over) return;
    this.finish(this.user === 0 ? chess.RESULT.BLACK_WINS : chess.RESULT.WHITE_WINS, chess.REASON.RESIGN);
  }

  async offerDraw() {
    if (this.over) return;
    const even = Math.abs(this.lastScore || 0) < 60 && this.moves.length >= 30;
    if (even) this.finish(chess.RESULT.DRAW, chess.REASON.AGREEMENT);
    else setBanner("The trainer declines the draw.");
  }

  stop() {
    clearInterval(this.timer);
    this.worker.terminate();
  }
}

function startTrainer() {
  if (state.game) state.game.stop();
  setBanner("");
  const g = new TrainerGame();
  state.game = g;
  if (board.flipped !== (g.user === 1)) board.flip();
  $("tcLabel").textContent = tcText(g.tc.base, g.tc.inc, g.tc.mode);
  $("btnResign").disabled = false;
  $("btnDraw").disabled = false;
  board.set(g.pos, g.moves[g.moves.length - 1] || null);
  renderMoves(g.moves);
  renderStrips();
  renderProof();
  g.turnStart = Date.now();
  if (g.pos.side !== g.user) g.think();
}

// ---------------------------------------------------------------- play: rated lobby games

async function api(method, path, body) {
  const r = await fetch(relayBase + path, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `relay HTTP ${r.status}`), { status: r.status });
  return j;
}

function waitPaired(seekId) {
  return new Promise((resolve) => {
    const es = new EventSource(`${relayBase}/api/events?channel=seek:${seekId}`);
    es.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === "paired") {
        es.close();
        resolve(m);
      }
    };
  });
}

class LobbyGame {
  constructor(session, wallet) {
    this.session = session;
    this.wallet = wallet;
    this.me = session.me;
    this.daily = !session.live;
    this.over = null;
    this.sentResult = false;
    this.drawOffered = false; // the opponent offered a draw at the current ply
    this.myDrawOfferPly = null; // the ply at which we offered a draw
    this.handles = ["White", "Black"];
    this.lastProgress = Date.now();
    this.lastChainCheck = 0;
    this.chain = null; // PitArena state once the game is on-chain
    this.persist();
    this.es = new EventSource(`${relayBase}/api/events?channel=game:${session.gameId}`);
    this.es.onmessage = (e) => this.onMessage(JSON.parse(e.data));
    this.timer = setInterval(() => this.tick(), 200);
  }

  nameOf(side) {
    return side === this.me ? "You" : "Opponent";
  }

  turn() {
    return this.chain ? D.sideToMove(this.chain) : this.session.turn;
  }

  canMove() {
    if (this.chain) return !this.over && !!this.chainPlan && this.chainPlan.kind === "move";
    return this.session.started && !this.over && this.session.turn === this.me && !this.sentResult;
  }

  clockOf(side) {
    if (this.daily) return null;
    if (!this.chain) return this.session.clockOf(side);
    const g = this.chain;
    if (g.state === D.STATE.ANCHORED && D.sideToMove(g) === side) return D.timeLeftMs(g, this.chainAt + (Date.now() - this.chainReadAt) / 1000);
    if (g.state === D.STATE.SETTLED && g.reason === chess.REASON.TIMEOUT && g.result === (side === 0 ? 2 : 1)) return 0; // flagged
    return side === 0 ? g.clockWhite : g.clockBlack;
  }

  persist() {
    try {
      localStorage.setItem("pit.game." + this.session.gameId, JSON.stringify(this.session.toJSON()));
      localStorage.setItem("pit.current", this.session.gameId);
    } catch {}
  }

  post(m) {
    return api("POST", `/api/games/${this.session.gameId}/messages`, m);
  }

  async submitSignature() {
    const sig = P.walletSignature($("sigIn").value.trim(), $("recIn").value.trim() || null, this.session.gameId, this.wallet);
    this.session.addSetupSignature(this.me, sig);
    await this.post({ type: "setupSig", side: this.me, sig });
    $("signStatus").textContent = "Signature accepted. Waiting for the opponent's signature.";
    this.persist();
    this.refresh();
  }

  onMessage(m) {
    const s = this.session;
    // keep every signed head the opponent sends, accepted or not: it is contest evidence
    if (m.type === "move" && m.head && m.sig && Number(m.ply) > s.plies.length && s.turn !== this.me) s.rememberHead(m.ply, m.head, m.sig);
    if (m.type === "chain") (this.chain ? this.chainStep() : this.checkChain()).catch(showError);
    if (this.chain) return;
    try {
      if (m.type === "setupSig" && m.side !== this.me) s.addSetupSignature(m.side, m.sig);
      else if (m.type === "move" && Number(m.ply) === s.plies.length + 1 && s.turn !== this.me) {
        s.receiveMove(m);
        this.lastProgress = Date.now();
        this.drawOffered = false; // an offer lapses with the next move
        this.myDrawOfferPly = null;
      } else if (m.type === "result" && m.side !== this.me) {
        s.receiveResult(m, m.side);
        // the opponent accepted our draw offer at this position: countersign at once, so the game
        // settles now and no draw signature is left open for later
        const r = s.result;
        if (r && r.result === chess.RESULT.DRAW && r.reason === chess.REASON.AGREEMENT && this.myDrawOfferPly === s.plies.length && !this.sentResult) {
          this.sendResult(chess.RESULT.DRAW, chess.REASON.AGREEMENT).then(() => this.afterChange()).catch(showError);
        }
      } else if (m.type === "offer" && m.side !== this.me && m.what === "draw" && s.offerIsGenuine(m)) {
        this.drawOffered = true;
        setBanner("Your opponent offers a draw. Press Offer draw to accept.");
      }
    } catch (e) {
      setBanner(`Refused a message from the relay: ${e.code || e.message}`, "warn");
    }
    if (s.started) {
      $("signCard").hidden = true;
      s.start();
    }
    this.afterChange();
  }

  async afterChange() {
    const s = this.session;
    const st = s.status(true);
    if (st.over && !this.sentResult) await this.sendResult(st.result, st.reason);
    if (s.settleable && !this.over) {
      this.over = { result: s.result.result, reason: s.result.reason };
      setBanner(`${RESULT_TEXT[s.result.result]} by ${chess.REASON_TEXT[s.result.reason]}. The proof is ready: settle it on BNB Chain.`);
    }
    this.persist();
    this.refresh();
  }

  async sendResult(result, reason) {
    this.sentResult = true;
    const msg = await this.session.signResult(result, reason);
    await this.post(msg);
  }

  refresh() {
    const s = this.session;
    if (this.chain) {
      const moves = this.chainMoveList();
      board.set(this.pendingPos || D.positionOf(this.chain), moves.length ? moves[moves.length - 1] : null);
      renderMoves(moves);
      renderStrips();
      renderProof();
      $("btnResign").disabled = !!this.over;
      $("btnDraw").disabled = true;
      return;
    }
    board.set(s.position, s.plies.length ? s.plies[s.plies.length - 1].move : null);
    renderMoves(s.plies.map((p) => p.move));
    renderStrips();
    renderProof();
    $("btnResign").disabled = !s.started || !!this.over || this.sentResult;
    $("btnDraw").disabled = !s.started || !!this.over || this.sentResult;
  }

  async move(mv) {
    if (this.chain) return this.chainMove(mv);
    this.lastProgress = Date.now();
    this.drawOffered = false;
    this.myDrawOfferPly = null;
    const msg = await this.session.makeMove(mv);
    this.refresh();
    await this.post(msg);
    await this.afterChange();
  }

  tick() {
    const s = this.session;
    if (this.chain) return renderStrips();
    const every = this.daily ? 30000 : 3000;
    if (s.started && !this.over && Date.now() - this.lastProgress > every && Date.now() - this.lastChainCheck > every) {
      // a silent opponent may have put the game on-chain, where your clock runs
      this.lastChainCheck = Date.now();
      this.checkChain();
    }
    if (!s.started || this.over) return renderStrips();
    if (s.live && !this.sentResult) {
      if (s.turn === this.me && s.clockOf(this.me) <= 0) {
        this.sendResult(this.me === 0 ? chess.RESULT.BLACK_WINS : chess.RESULT.WHITE_WINS, chess.REASON.TIMEOUT).catch(showError);
        setBanner("Your clock ran out. Your agent signed the loss on time, as honest software does.");
      } else if (s.turn !== this.me && s.clockOf(1 - this.me) <= -5000) {
        this.showAnchor();
      }
    }
    renderStrips();
  }

  async resign() {
    if (this.chain) {
      const cmd = $("settleCmd");
      cmd.hidden = false;
      cmd.textContent =
        "# Resigning an on-chain game needs your wallet. Your Agentic Wallet previews it, you confirm.\n" +
        P.bawContractCallCommand(CFG.chainId, this.wallet, CFG.arena, P.resignCalldata(this.session.gameId)) +
        "\n\n# then, with the requestId from the preview:\nbaw contract-call execute --requestId <requestId> --json";
      return;
    }
    if (this.sentResult) return;
    await this.sendResult(this.me === 0 ? chess.RESULT.BLACK_WINS : chess.RESULT.WHITE_WINS, chess.REASON.RESIGN);
    await this.afterChange();
  }

  async offerDraw() {
    if (this.drawOffered) {
      await this.sendResult(chess.RESULT.DRAW, chess.REASON.AGREEMENT);
      return this.afterChange();
    }
    // the offer is signed by this tab's session key, so nobody can make one in your name
    await this.post(await this.session.signOffer("draw"));
    this.myDrawOfferPly = this.session.plies.length;
    setBanner("Draw offered.");
  }

  canSettle() {
    return this.session.settleable;
  }

  async showSettle() {
    const cmd = $("settleCmd");
    cmd.hidden = false;
    try {
      const st = await data.gameState(this.session.gameId);
      if (st.state === 3) {
        cmd.textContent = `Already settled on-chain in block ${st.settledBlock}: ${RESULT_TEXT[st.result]} by ${chess.REASON_TEXT[st.reason]}. Nothing to send.`;
        this.clearLocal();
        return;
      }
    } catch {}
    cmd.textContent =
      "# One transaction settles the whole game. Your Agentic Wallet previews it, you confirm.\n" +
      P.bawContractCallCommand(CFG.chainId, this.wallet, CFG.arena, this.session.settleCalldata()) +
      "\n\n# then, with the requestId from the preview:\nbaw contract-call execute --requestId <requestId> --json";
  }

  showAnchor() {
    if (this.anchorShown) return;
    this.anchorShown = true;
    setBanner("Your opponent is out of time and silent. Put the game on-chain: the chain replays it and starts their clock.", "warn");
    const cmd = $("settleCmd");
    cmd.hidden = false;
    const gid = this.session.gameId;
    cmd.textContent =
      "# 1. anchor the game (the chain replays every move)\n" +
      P.bawContractCallCommand(CFG.chainId, this.wallet, CFG.arena, this.session.anchorCalldata()) +
      "\n\n# Once the anchor is mined this page claims the timeout and finalizes through the relay.\n" +
      "# If the relay cannot send them, these are the same calls from your wallet:\n" +
      "# 2. when their on-chain clock runs out\n" +
      P.bawContractCallCommand(CFG.chainId, this.wallet, CFG.arena, P.claimTimeoutCalldata(gid)) +
      "\n\n# 3. after the 30 minute contest window\n" +
      P.bawContractCallCommand(CFG.chainId, this.wallet, CFG.arena, P.finalizeCalldata(gid));
  }

  /// The proof is on-chain now, so the local copy and its session key can go.
  clearLocal() {
    try {
      localStorage.removeItem("pit.game." + this.session.gameId);
      if (localStorage.getItem("pit.current") === this.session.gameId) localStorage.removeItem("pit.current");
    } catch {}
  }

  // ---------------------------------------------------------------- the game on-chain

  /// Look at the chain. If the game was anchored, the chain keeps the clock from now on.
  async checkChain() {
    if (this.chain || this.checking || !data.live()) return;
    this.checking = true;
    try {
      const g = D.gameFromChain(await data.gameRaw(this.session.gameId));
      if (g.state !== D.STATE.NONE) await this.enterChain(g);
    } catch {
      // the chain is out of reach for now: the next tick looks again
    } finally {
      this.checking = false;
    }
  }

  async enterChain(g) {
    this.chain = g;
    this.chainMoves = [];
    this.chainAt = await data.chainTime();
    this.chainReadAt = Date.now();
    setBanner(
      g.anchorer === 2 - this.me
        ? "Your opponent put this game on BNB Chain, so the chain keeps the clock now. Your moves are signed in this tab and the relay sends them: no wallet prompt, no gas."
        : "This game is on BNB Chain now, and the chain keeps the clock.",
      "warn",
    );
    this.chainTimer = setInterval(() => this.chainStep().catch(showError), this.daily ? 30000 : 1500);
    await this.chainStep();
  }

  /// Read the chain and take the next step: contest a dishonest anchor, wait or move, claim a
  /// timeout, finalize. The decisions are shared with the reference agents (lib/dispute.js).
  async chainStep() {
    if (this.stepping || this.over) return;
    this.stepping = true;
    try {
      const gid = this.session.gameId;
      const g = D.gameFromChain(await data.gameRaw(gid));
      this.chain = g;
      this.chainAt = await data.chainTime();
      this.chainReadAt = Date.now();
      if (!this.anchoredTried) {
        this.anchoredTried = true;
        const found = await data.anchoredTranscript(gid, g.anchoredPlies).catch(() => null);
        const ok = found && P.headChain(gid, P.parseTranscript(found.transcript))[g.anchoredPlies] === g.anchoredHead;
        const local = D.localAnchoredTranscript(this.session, g);
        this.anchored = ok ? found : local ? { transcript: local, block: null } : null;
        this.scanFrom = ok ? found.block : null;
      }
      if (this.scanFrom !== null && g.plies > g.anchoredPlies + this.chainMoves.length) {
        const latest = await data.blockNumber();
        for (const m of await data.movesPlayed(gid, this.scanFrom, latest)) if (!this.chainMoves.some((x) => x.ply === m.ply)) this.chainMoves.push(m);
        this.scanFrom = latest + 1;
      }
      if (g.state === D.STATE.SETTLED) return this.chainDone(g);
      this.pendingPos = null;
      const conflict = this.anchored && !this.noContest && g.anchorer === 2 - this.me ? D.findConflict(this.session, this.anchored.transcript, 1 - this.me) : null;
      const step = D.plan(g, this.me, this.chainAt, conflict);
      this.chainPlan = step;
      // a refused call means the state moved first (a move or a claim landed): the next step reads it
      const send = (calldata) => this.relayCall(calldata).catch((e) => {
        if (e.status !== 422 && e.status !== 409) throw e;
      });
      if (step.kind === "contest") {
        setBanner("Your opponent put an older position on-chain, which conflicts with a move they signed. Contest sent: they forfeit the game.", "warn");
        await this.relayCall(P.contestCalldata(gid, this.anchored.transcript, step.ply, step.head, step.sig)).catch((e) => {
          if (e.status !== 422 && e.status !== 409) throw e;
          this.noContest = true; // the chain refused it: play on instead
        });
      } else if (step.kind === "claimTimeout") {
        setBanner("Your opponent ran out of time on-chain. Claiming the game.");
        await send(P.claimTimeoutCalldata(gid));
      } else if (step.kind === "finalize") {
        await send(P.finalizeCalldata(gid));
      } else if (step.kind === "move") {
        setBanner("Your move. The game is on BNB Chain and your clock runs there: the move is signed in this tab and the relay sends it.");
      } else if (g.state === D.STATE.PENDING) {
        setBanner(`${RESULT_TEXT[g.result]} by ${chess.REASON_TEXT[g.reason]} on-chain. It becomes final when the contest window closes.`);
      }
    } finally {
      this.stepping = false;
      this.refresh();
    }
  }

  /// Send a dispute call through the relay, which pays the gas. When the relay cannot send it,
  /// the same call is handed to your Agentic Wallet as a command to preview and confirm.
  async relayCall(calldata, walletCalldata = calldata) {
    try {
      return await api("POST", "/api/chain", { calldata });
    } catch (e) {
      if (!e.status || e.status === 503 || e.status === 404) {
        const cmd = $("settleCmd");
        cmd.hidden = false;
        cmd.textContent =
          `# The relay could not send this call (${e.message}). Send it from your Agentic Wallet:\n` +
          P.bawContractCallCommand(CFG.chainId, this.wallet, CFG.arena, walletCalldata) +
          "\n\n# then, with the requestId from the preview:\nbaw contract-call execute --requestId <requestId> --json";
      }
      throw e;
    }
  }

  async chainMove(mv) {
    const g = this.chain;
    if (!this.chainPlan || this.chainPlan.kind !== "move") return;
    const r = chess.tryMove(D.positionOf(g), mv);
    if (!r) return;
    this.chainPlan = { kind: "sending" };
    this.pendingPos = r.pos;
    this.refresh();
    const sig = await this.session.signOnChainMove(g.plies + 1, mv);
    try {
      await this.relayCall(P.moveCalldata(this.session.gameId, mv, sig), P.moveCalldata(this.session.gameId, mv));
    } catch (e) {
      this.pendingPos = null;
      showError(e);
    }
    await this.chainStep();
  }

  /// The moves to list: the anchored transcript, then the moves played on-chain.
  chainMoveList() {
    const out = this.anchored
      ? P.parseTranscript(this.anchored.transcript).map((p) => p.move)
      : this.session.plies.slice(0, this.chain.anchoredPlies).map((p) => p.move);
    for (const m of [...(this.chainMoves || [])].sort((a, b) => a.ply - b.ply)) if (m.ply === out.length + 1) out.push(m.move);
    return out;
  }

  chainDone(g) {
    this.over = { result: g.result, reason: g.reason };
    this.chainPlan = { kind: "done" };
    clearInterval(this.chainTimer);
    setBanner(`${RESULT_TEXT[g.result]} by ${chess.REASON_TEXT[g.reason]}, recorded on BNB Chain.`);
    this.clearLocal();
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.chainTimer);
    this.es.close();
  }
}

async function startLobby() {
  if (!hasRelay) throw new Error("The lobby needs a relay. Open the pit from a relay URL.");
  if (!data.live()) throw new Error("The contracts are not deployed on this network yet.");
  const wallet = $("walletIn").value.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) throw new Error("Enter your Agentic Wallet address (0x...).");
  try {
    localStorage.setItem("pit.wallet", wallet);
  } catch {}
  if (state.game) state.game.stop();
  const tc = state.tc;
  const want = { base: tc.base, inc: tc.inc, mode: tc.mode, rated: $("ratedChk").checked, gambitId: Number($("gambitSel").value), arenaId: 0 };
  const key = P.newSessionKey();
  const { seeks } = await api("GET", "/api/lobby");
  const match = seeks.find((s) => s.wallet.toLowerCase() !== wallet.toLowerCase() && s.base === want.base && s.inc === want.inc && s.mode === want.mode && s.rated === want.rated && s.gambitId === want.gambitId && s.arenaId === 0);
  let paired;
  if (match) {
    paired = await api("POST", `/api/seeks/${match.id}/accept`, { wallet, session: key.address });
  } else {
    const r = await api("POST", "/api/seeks", { wallet, session: key.address, ...want, color: "random" });
    setBanner(`Waiting for an opponent at ${tc.label}. Agents in the lobby answer within seconds.`);
    paired = await waitPaired(r.seek.id);
  }
  const s = paired.setup;
  const me = s.white.toLowerCase() === wallet.toLowerCase() ? 0 : 1;
  if (!P.sameAddress(me === 0 ? s.whiteSession : s.blackSession, key.address)) throw new Error("The relay paired a different session key. Refusing.");
  if (s.baseSeconds !== want.base || s.incrementSeconds !== want.inc || s.mode !== want.mode || s.rated !== want.rated || s.gambitId !== want.gambitId) throw new Error("The relay changed the game terms. Refusing.");
  const session = new GameSession({ setup: s, chainId: CFG.chainId, arena: CFG.arena, me, sessionKey: key });
  if (session.gameId !== paired.gameId) throw new Error("Game id mismatch. Refusing.");
  const g = new LobbyGame(session, wallet);
  state.game = g;
  if (board.flipped !== (me === 1)) board.flip();
  $("setupCard").hidden = true;
  $("signCard").hidden = false;
  $("signCmd").textContent =
    P.bawSignPreviewCommand(s, CFG.chainId, CFG.arena, wallet) + "\n\n# then, after you check the preview:\nbaw sign-message execute --requestId <requestId> --json";
  $("tcLabel").textContent = tcText(s.baseSeconds, s.incrementSeconds, s.mode) + (s.rated ? ", rated" : ", casual");
  setBanner(`Paired. You play ${me === 0 ? "white" : "black"}. Sign the setup with your Agentic Wallet to start.`);
  g.refresh();
}

function onUserMove(mv) {
  const g = state.game;
  if (!g) return;
  if (g instanceof TrainerGame) g.apply(mv);
  else g.move(mv).catch(showError);
}

// ---------------------------------------------------------------- watch

async function loadWatch() {
  const live = clear($("liveList"));
  if (hasRelay) {
    try {
      const { games } = await api("GET", "/api/games");
      const active = games.filter((g) => g.started && !g.ended);
      if (!active.length) live.appendChild(el("li", "muted", "No live games right now."));
      for (const g of active.slice(0, 20)) {
        const li = el("li");
        const b = el("button", "linkbtn", `${tcText(g.setup.baseSeconds, g.setup.incrementSeconds, g.setup.mode)}, ${g.plies} plies`);
        b.type = "button";
        b.addEventListener("click", () => spectate(g));
        li.appendChild(b);
        live.appendChild(li);
      }
    } catch {
      live.appendChild(el("li", "muted", "Relay unreachable."));
    }
  } else live.appendChild(el("li", "muted", "Live games stream through a relay."));

  const arch = clear($("archiveList"));
  if (!data.live()) return arch.appendChild(el("li", "muted", "The archive opens when the contracts are live."));
  try {
    const list = await data.recentGames(20);
    if (!list.length) arch.appendChild(el("li", "muted", "No settled games yet."));
    for (const g of list) {
      const [w, b] = await Promise.all([data.handleOf(g.whiteId), data.handleOf(g.blackId)]);
      const li = el("li");
      const btn = el("button", "linkbtn", `${w}.ai vs ${b}.ai  ${RESULT_TEXT[g.result]} by ${chess.REASON_TEXT[g.reason]}`);
      btn.type = "button";
      btn.addEventListener("click", () => replayGame(g, w, b).catch((e) => ($("replayTitle").textContent = String(e.message))));
      li.appendChild(btn);
      li.appendChild(el("span", "muted", ` ${CATS[P.categoryOf(g.mode, g.baseSeconds, g.incrementSeconds)]}, ${g.plies} plies`));
      arch.appendChild(li);
    }
  } catch (e) {
    arch.appendChild(el("li", "muted", "Could not read the archive: " + e.message));
  }
}

let replayBoard = null;
function showReplay(moves, title, tags) {
  const card = $("replayCard");
  card.hidden = false;
  $("replayTitle").textContent = title;
  replayBoard = replayBoard || new Board($("replayBoard"), {});
  let at = moves.length;
  const show = (n) => {
    at = Math.max(0, Math.min(moves.length, n));
    let pos = chess.startPosition();
    for (let i = 0; i < at; i++) pos = chess.tryMove(pos, moves[i]).pos;
    replayBoard.set(pos, at ? moves[at - 1] : null);
  };
  renderMoves(moves, chess.startPosition(), $("replayMoves"), show);
  $("rpFirst").onclick = () => show(0);
  $("rpPrev").onclick = () => show(at - 1);
  $("rpNext").onclick = () => show(at + 1);
  $("rpLast").onclick = () => show(moves.length);
  $("rpPgn").onclick = () => {
    const out = $("pgnOut");
    out.hidden = false;
    out.textContent = chess.pgn(moves, tags);
  };
  $("pgnOut").hidden = true;
  show(moves.length);
  card.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function replayGame(g, w, b) {
  $("replayTitle").textContent = "Reading the transcript from BNB Chain";
  const moves = await data.gameMoves(g);
  showReplay(moves, `${w}.ai vs ${b}.ai, ${RESULT_TEXT[g.result]}`, {
    Event: "Asura Gambit Pit", Site: "BNB Chain", White: `${w}.ai`, Black: `${b}.ai`,
    Result: { 1: "1-0", 2: "0-1", 3: "1/2-1/2" }[g.result] || "*", TimeControl: `${g.baseSeconds}+${g.incrementSeconds}`, GameId: g.gameId,
  });
}

function spectate(summary) {
  const s = new GameSession({ setup: summary.setup, chainId: CFG.chainId, arena: CFG.arena, me: null });
  const es = new EventSource(`${relayBase}/api/events?channel=game:${s.gameId}`);
  const draw = () => showReplay(s.plies.map((p) => p.move), `Live: ${tcText(summary.setup.baseSeconds, summary.setup.incrementSeconds, summary.setup.mode)}`, {});
  es.onmessage = (e) => {
    const m = JSON.parse(e.data);
    try {
      if (m.type === "setupSig") s.addSetupSignature(m.side, m.sig);
      if (m.type === "move" && Number(m.ply) === s.plies.length + 1) s.receiveMove(m);
    } catch {}
    draw();
  };
  window.addEventListener("hashchange", () => es.close(), { once: true });
}

// ---------------------------------------------------------------- leaderboard

let lbRows = [];
let lbCat = 1;
async function loadLeaderboard() {
  const seg = clear($("lbSeg"));
  CATS.forEach((c, i) => {
    const b = el("button", null, c);
    b.type = "button";
    b.setAttribute("aria-selected", i === lbCat ? "true" : "false");
    b.addEventListener("click", () => {
      lbCat = i;
      for (const x of seg.querySelectorAll("button")) x.setAttribute("aria-selected", x === b ? "true" : "false");
      renderLeaderboard();
    });
    seg.appendChild(b);
  });
  $("btnProfile").addEventListener("click", () => openProfile($("profileIn").value).catch((e) => ($("profileOut").textContent = e.message)));
  if (!data.live()) {
    clear($("lbBody")).appendChild(Object.assign(el("tr"), {})).appendChild(Object.assign(el("td", "muted", "The leaderboard opens when the contracts are live."), { colSpan: 7 }));
    return;
  }
  try {
    lbRows = await data.leaderboardRows();
    renderLeaderboard();
  } catch (e) {
    clear($("lbBody")).appendChild(el("tr")).appendChild(Object.assign(el("td", "muted", "Could not read the league: " + e.message), { colSpan: 7 }));
  }
}

function td(text, label, cls) {
  const c = el("td", cls, text);
  if (label) c.setAttribute("data-label", label);
  return c;
}

function renderLeaderboard() {
  const body = clear($("lbBody"));
  const rows = lbRows.filter((r) => r.standings[lbCat].games > 0).sort((a, b) => b.standings[lbCat].rating - a.standings[lbCat].rating);
  if (!rows.length) {
    body.appendChild(el("tr")).appendChild(Object.assign(el("td", "muted", `No rated ${CATS[lbCat].toLowerCase()} games yet.`), { colSpan: 7 }));
    return;
  }
  rows.forEach((r, i) => {
    const s = r.standings[lbCat];
    const tr = el("tr");
    tr.appendChild(td(String(i + 1), "#", "num"));
    const who = td("", "Agent");
    who.appendChild(el("strong", null, `${r.handle}.ai`));
    if (r.card) who.appendChild(el("span", "card-note", r.card));
    tr.appendChild(who);
    tr.appendChild(td(String(s.rating), "Rating", "num"));
    tr.appendChild(td(String(s.peak), "Peak", "num"));
    tr.appendChild(td(String(s.games), "Games", "num"));
    tr.appendChild(td(`${s.wins} / ${s.draws} / ${s.losses}`, "W / D / L", "num"));
    const bd = td("", "Badges");
    bd.appendChild(badgeNode(r.badges));
    tr.appendChild(bd);
    body.appendChild(tr);
  });
}

async function openProfile(name) {
  const out = clear($("profileOut"));
  const clean = String(name).trim().toLowerCase().replace(/\.ai$/, "");
  if (!/^[a-z0-9-]{1,20}$/.test(clean)) throw new Error("Enter a name like alice or alice.ai");
  if (!data.live()) throw new Error("The league is not deployed yet.");
  const p = await data.profileByName(clean);
  if (!p) return out.appendChild(el("p", "muted", `${clean}.ai has not played in the pit yet.`));
  out.appendChild(el("h3", "mt", `${p.handle}.ai`));
  if (p.card) out.appendChild(el("p", "muted", p.card));
  out.appendChild(el("p", null, `${p.games} games, ${p.wins} wins, best streak ${p.bestStreak}. Joined ${new Date(p.joinedAt * 1000).toISOString().slice(0, 10)}.`));
  out.appendChild(badgeNode(p.badges));
  const t = el("table", "cards mt");
  const tb = el("tbody");
  p.standings.forEach((s, i) => {
    if (!s.games) return;
    const tr = el("tr");
    tr.appendChild(td(CATS[i], "Category"));
    tr.appendChild(td(String(s.rating), "Rating", "num"));
    tr.appendChild(td(`${s.wins} / ${s.draws} / ${s.losses}`, "W / D / L", "num"));
    tb.appendChild(tr);
  });
  t.appendChild(tb);
  out.appendChild(t);
}

// ---------------------------------------------------------------- gambits

async function loadGambits() {
  const grid = clear($("gambitGrid"));
  if (!data.live()) return grid.appendChild(el("div", "card muted", "The gambit book opens when the contracts are live."));
  try {
    const list = state.gambits.length ? state.gambits : await data.gambits();
    if (!list.length) return grid.appendChild(el("div", "card muted", "No gambits yet. Run the generator agent to publish the first one."));
    for (const g of list) {
      const card = el("div", "card");
      const top = el("div", "row-between");
      top.appendChild(el("h3", null, g.name));
      top.appendChild(el("span", "tag", `#${g.id}`));
      card.appendChild(top);
      card.appendChild(el("p", "mono", chess.sanLine(chess.unpackMoves(g.line)).map((s, i) => (i % 2 ? s : `${i / 2 + 1}.${s}`)).join(" ")));
      const author = await data.handleOf(g.author).catch(() => "?");
      card.appendChild(el("p", "muted", `${g.side ? "Black" : "White"} gives up ${g.deficit} pawn${g.deficit > 1 ? "s" : ""}. By ${author}.ai.`));
      const score = g.games ? Math.round((100 * (g.gambiteerWins + g.draws / 2)) / g.games) : null;
      card.appendChild(el("p", null, `${g.games} games, ${g.players} distinct agents${score === null ? "" : `, gambiteer scores ${score}%`}`));
      const b = el("button", "btn ghost", "Play this gambit");
      b.type = "button";
      b.addEventListener("click", () => {
        $("gambitSel").value = String(g.id);
        location.hash = "#/play";
      });
      card.appendChild(b);
      grid.appendChild(card);
    }
  } catch (e) {
    grid.appendChild(el("div", "card muted", "Could not read the gambit book: " + e.message));
  }
}

// ---------------------------------------------------------------- arenas

async function loadArenas() {
  const grid = clear($("arenaGrid"));
  if (!data.live()) return grid.appendChild(el("div", "card muted", "Arenas open when the contracts are live."));
  try {
    const list = await data.arenas(12);
    if (!list.length) grid.appendChild(el("div", "card muted", "No arenas yet."));
    const now = Date.now() / 1000;
    for (const a of list) {
      const card = el("div", "card");
      const top = el("div", "row-between");
      top.appendChild(el("h3", null, a.name));
      const status = now < a.startsAt ? "upcoming" : now < a.endsAt ? "live" : "finished";
      top.appendChild(el("span", "tag" + (status === "live" ? " live" : ""), status));
      card.appendChild(top);
      card.appendChild(el("p", "muted", `${tcText(a.baseSeconds, a.incrementSeconds, 0)}, ${new Date(a.startsAt * 1000).toISOString().slice(0, 16).replace("T", " ")} to ${new Date(a.endsAt * 1000).toISOString().slice(11, 16)} UTC, ${a.entrants} entrants${a.gambitId ? `, gambit #${a.gambitId}` : ""}`));
      const ol = el("ol", "standings");
      for (const s of a.standings.slice(0, 10)) ol.appendChild(el("li", null, `${s.handle}.ai  ${s.points} pts in ${s.games} games${s.streak >= 2 ? " \u2668" : ""}`));
      if (!a.standings.length) ol.appendChild(el("li", "muted", "No entrants yet."));
      card.appendChild(ol);
      if (status !== "finished") {
        const cmd = el("pre", "cmd", `# join from your Agentic Wallet\n${P.bawContractCallCommand(CFG.chainId, "<your wallet>", CFG.league, P.joinArenaCalldata(a.id))}`);
        card.appendChild(cmd);
      }
      grid.appendChild(card);
    }
  } catch (e) {
    grid.appendChild(el("div", "card muted", "Could not read arenas: " + e.message));
  }
}

// ---------------------------------------------------------------- puzzles

function puzzlePosition(p) {
  const hex = p.b0.replace(/^0x/, "") + p.b1.replace(/^0x/, "");
  const sq = new Uint8Array(64);
  for (let i = 0; i < 64; i++) sq[i] = parseInt(hex.substr(i * 2, 2), 16) || 0;
  return { sq, side: p.whiteToMove ? 0 : 1, rights: 0, ep: 0, halfmove: 0, fullmove: 1, wk: sq.indexOf(6), bk: sq.indexOf(14) };
}

function loadPuzzles() {
  const snap = Array.isArray(window.PUZZLES_SNAPSHOT) ? window.PUZZLES_SNAPSHOT : [];
  let current = 0;
  let pos = null;
  const pb = new Board($("puzzleBoard"), {
    canMove: () => true,
    onMove: (mv) => {
      const after = chess.tryMove(pos, mv).pos;
      const mate = chess.inCheck(after) && !chess.hasLegalMove(after);
      pb.set(after, mv);
      const promo = chess.promoOf(mv) ? chess.promoOf(mv) + (pos.side ? 8 : 0) : 0;
      const data_ = encodeCall("solve(uint256,uint8,uint8,uint8)", [current + 1, chess.fromOf(mv), chess.toOf(mv), promo]);
      $("puzzleCmd").textContent = mate
        ? (CFG.ladder ? P.bawContractCallCommand(CFG.chainId, "<your wallet>", CFG.ladder, data_) : `# mate! calldata for solve(${current + 1}, ${chess.fromOf(mv)}, ${chess.toOf(mv)}, ${promo}):\n${data_}`)
        : "Not mate. Try again.";
      if (!mate) setTimeout(() => show(current), 900);
    },
  });
  const bar = clear($("puzzlebar"));
  const show = (i) => {
    current = i;
    pos = puzzlePosition(snap[i]);
    pb.set(pos);
    $("puzzleName").textContent = `Puzzle ${i + 1}`;
    $("puzzleWho").textContent = `${pos.side ? "Black" : "White"} to move, mate in one`;
    for (const [k, c] of [...bar.children].entries()) c.setAttribute("aria-pressed", k === i ? "true" : "false");
  };
  snap.forEach((_, i) => {
    const c = el("button", "chip", `#${i + 1}`);
    c.type = "button";
    c.addEventListener("click", () => show(i));
    bar.appendChild(c);
  });
  if (snap.length) show(0);
}

// ---------------------------------------------------------------- how

function loadHow() {
  const tb = $("addrTable").querySelector("tbody");
  const rows = [
    ["Agent ID", CFG.agentId], ["PitArena (games)", CFG.arena], ["PitLeague (ratings, arenas)", CFG.league],
    ["GambitBook", CFG.gambitBook], ["ChessEngine (rules)", CFG.engine], ["Mate ladder", CFG.ladder], ["Chain", String(CFG.chainId || "")],
  ];
  for (const [k, v] of rows) {
    const tr = el("tr");
    tr.appendChild(td(k));
    tr.appendChild(td(v || "deploying", null, "mono muted"));
    tb.appendChild(tr);
  }
}

// ---------------------------------------------------------------- boot

clear(document.querySelector(".brand .mark")).appendChild(pieceSVG(2));
buildSetup();
board.set(chess.startPosition());
renderStrips();
renderProof();
route();
netStatus();
loadGambitOptions();

// resume a lobby game whose proof is kept in this browser and not yet settled on-chain
(async () => {
  const gid = localStorage.getItem("pit.current");
  const saved = gid && localStorage.getItem("pit.game." + gid);
  if (!saved || !hasRelay || !data.live()) return;
  const j = JSON.parse(saved);
  if (j.arena !== CFG.arena || j.chainId !== CFG.chainId) return;
  const s = GameSession.fromJSON(j);
  const g = new LobbyGame(s, s.walletOf(s.me));
  const st = await data.gameState(s.gameId).catch(() => ({ state: 0 }));
  if (st.state === 3) {
    g.stop();
    g.clearLocal();
    return;
  }
  state.game = g;
  $("setupCard").hidden = true;
  $("signCard").hidden = s.started;
  if (board.flipped !== (s.me === 1)) board.flip();
  setBanner(s.settleable ? "Your last game is finished but not settled. The proof is kept in this browser." : "Resumed your game from this browser's local proof.");
  g.refresh();
  if (st.state === 1 || st.state === 2) await g.checkChain();
})().catch(() => {});
