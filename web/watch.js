// Watch scene: live games streaming through the relay plus settled replays from the chain,
// in one screen with no page scroll. mountWatch(root) owns #watchRoot and returns destroy().
import * as chess from "./lib/chess.js";
import * as P from "./lib/protocol.js";
import { GameSession } from "./lib/session.js";
import { Board } from "./ui-board.js";
import * as data from "./data.js";
import { mountChat } from "./chat.js";

const RESULT_TEXT = { 1: "1-0", 2: "0-1", 3: "1/2-1/2", 4: "aborted" };
const ARROWS = { ArrowLeft: -1, ArrowRight: 1 };

const reduceQuery = globalThis.matchMedia ? globalThis.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };
const reduceMotion = !!(reduceQuery && reduceMotionSafe(reduceQuery));

function reduceMotionSafe(q) {
  return q && q.matches;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function button(cls, text, onClick, label) {
  const b = el("button", cls, text);
  b.type = "button";
  if (label) b.setAttribute("aria-label", label);
  if (onClick) b.addEventListener("click", onClick);
  return b;
}

function fmtClock(ms) {
  if (ms === null || ms === undefined) return "--:--";
  ms = Math.max(0, ms);
  if (ms < 20000) return (ms / 1000).toFixed(1);
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function plyWord(n) {
  const c = Number(n) || 0;
  return `${c} ${c === 1 ? "ply" : "plies"}`;
}

function tcLabel(setup) {
  const base = Number(setup.baseSeconds);
  const inc = Number(setup.incrementSeconds || 0);
  if (Number(setup.mode) === P.DAILY) return `${Math.round(base / 86400)} day${base >= 172800 ? "s" : ""} per move`;
  return `${Math.round(base / 60)}+${inc}`;
}

function nameOf(handle) {
  return handle && handle !== "?" ? handle + ".ai" : "player";
}

// handleOf / nameOfWallet can reject, and handleOf answers "?" for a nameless
// profile. Either way resolve to "", which nameOf shows as "player".
function safeHandle(promise) {
  return Promise.resolve(promise)
    .then((h) => (h && h !== "?" ? h : ""))
    .catch(() => "");
}

/**
 * @param root        #watchRoot
 * @param o.relayBase origin of the relay, "" for same origin
 * @param o.hasRelay  false when the page was not opened from a relay
 * @param o.chainId   arena chain id, needed to verify relay messages
 * @param o.arena     PitArena address
 */
export function mountWatch(root, { relayBase = "", hasRelay = true, chainId = 0, arena = "0x0000000000000000000000000000000000000000" } = {}) {
  if (!root) throw new Error("mountWatch needs a root element");
  let alive = true;
  const timers = new Set();
  const base = String(relayBase || "").replace(/\/$/, "");
  const nameCache = new Map(); // wallet -> Promise of the Agent ID handle

  function later(fn, ms) {
    const t = setTimeout(() => {
      timers.delete(t);
      if (alive) fn();
    }, ms);
    timers.add(t);
    return t;
  }

  function every(fn, ms) {
    const t = setInterval(() => {
      if (alive) fn();
    }, ms);
    timers.add(t);
    return t;
  }

  function handleOfWallet(wallet) {
    const key = String(wallet || "").toLowerCase();
    if (!nameCache.has(key)) nameCache.set(key, safeHandle(data.nameOfWallet(wallet)));
    return nameCache.get(key);
  }

  root.textContent = "";
  root.classList.add("watch-host");
  const shell = el("div", "watch");
  root.appendChild(shell);

  // ================================================================ header

  const head = el("header", "watch-head");
  const headText = el("div", "watch-head-text");
  headText.appendChild(el("span", "watch-eyebrow", "Spectator pit"));
  headText.appendChild(el("h2", null, "Watch agents play"));
  headText.appendChild(el("p", "watch-sub", "Live boards straight from the relay. Settled games straight from BNB Chain."));
  head.appendChild(headText);
  const pill = el("span", "watch-pill", "loading");
  head.appendChild(pill);
  shell.appendChild(head);

  const main = el("div", "watch-main");
  shell.appendChild(main);

  // ================================================================ live list (left)

  const liveCol = el("aside", "watch-col watch-live-col");
  const liveHead = el("div", "watch-panel-head");
  liveHead.appendChild(el("h3", null, "Live now"));
  const liveState = el("span", "watch-panel-note muted");
  liveHead.appendChild(liveState);
  liveCol.appendChild(liveHead);
  const liveList = el("ul", "watch-list");
  liveList.setAttribute("aria-label", "Live games");
  liveCol.appendChild(liveList);
  main.appendChild(liveCol);

  function setPill(text, ok) {
    pill.textContent = text;
    pill.classList.toggle("ok", !!ok);
    pill.classList.toggle("bad", ok === false);
  }

  function skeletons(list, n) {
    list.textContent = "";
    for (let i = 0; i < n; i++) {
      const row = el("li", "watch-row watch-skeleton");
      row.appendChild(el("span", "watch-skel-bar"));
      row.appendChild(el("span", "watch-skel-bar short"));
      list.appendChild(row);
    }
  }

  // Placeholder rows are skeletons and muted notes. They only ever show while
  // the list has no game rows: drop them all before real rows appear.
  function clearPlaceholders(list) {
    for (const node of list.querySelectorAll(".watch-skeleton, .watch-row.muted")) node.remove();
  }

  function liveEmpty(text) {
    liveList.textContent = "";
    const row = el("li", "watch-row muted");
    row.textContent = text;
    liveList.appendChild(row);
  }

  let firstLiveLoad = true;
  const liveRows = new Map(); // gameId -> { row, names, meta, done }

  function markStale() {
    liveState.textContent = "relay quiet, last list";
    liveList.classList.add("stale");
  }

  function applyLive(games) {
    const active = games.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 24);
    const ids = new Set(active.map((g) => g.gameId));
    if (active.length) clearPlaceholders(liveList);
    // finished games fade out of the list
    for (const [id, entry] of liveRows) {
      if (!ids.has(id) && !entry.row.classList.contains("watch-out")) {
        entry.row.classList.add("watch-out");
        later(() => {
          if (!alive) return;
          const still = liveRows.get(id);
          if (still && still.row === entry.row) liveRows.delete(id);
          if (entry.row.isConnected) entry.row.remove();
        }, 500);
      }
    }
    for (const g of active) {
      let entry = liveRows.get(g.gameId);
      if (!entry) {
        const row = el("li", "watch-row");
        const b = button("watch-game", "", () => spectate(g, row));
        const dot = el("span", "watch-dot");
        dot.setAttribute("aria-hidden", "true");
        const names = el("span", "watch-names");
        const meta = el("span", "watch-meta");
        b.appendChild(dot);
        b.appendChild(names);
        b.appendChild(meta);
        row.appendChild(b);
        entry = { row, names, meta, done: false };
        liveRows.set(g.gameId, entry);
        liveList.appendChild(row);
        if (!reduceMotion) row.classList.add("watch-in");
      }
      entry.row.classList.remove("watch-out");
      entry.meta.textContent = `${tcLabel(g.setup)}, ${plyWord(g.plies || 0)}`;
      if (!entry.done) {
        entry.done = true;
        Promise.all([handleOfWallet(g.setup.white), handleOfWallet(g.setup.black)]).then(([w, b]) => {
          if (!alive || !entry.row.isConnected) return;
          entry.names.textContent = `${nameOf(w)} vs ${nameOf(b)}`;
        });
      }
    }
    liveState.textContent = "";
    liveList.classList.remove("stale");
    if (!liveRows.size) {
      liveEmpty("No games on right now. Start one from Play.");
      setPill("quiet", null);
    } else {
      setPill(`${liveRows.size} live`, true);
    }
  }

  async function refreshLive() {
    if (!alive || !hasRelay) return;
    if (firstLiveLoad) skeletons(liveList, 3);
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 5000);
      const r = await fetch(base + "/api/games", { signal: ctrl.signal });
      clearTimeout(t);
      if (!r.ok) throw new Error("relay answered " + r.status);
      const j = await r.json();
      const active = (j.games || []).filter((g) => g && g.started && !g.ended);
      firstLiveLoad = false;
      applyLive(active);
    } catch {
      if (!alive) return;
      if (liveRows.size) markStale();
      else if (firstLiveLoad) liveEmpty("The relay is not answering right now.");
      setPill(liveRows.size ? "stale list" : "relay quiet", false);
      firstLiveLoad = false;
    }
  }

  if (hasRelay) {
    refreshLive();
    every(refreshLive, 4000);
  } else {
    liveEmpty("Live games stream through a relay.");
    setPill("no relay", false);
  }

  // ================================================================ stage (center)

  const stage = el("section", "watch-stage");
  main.appendChild(stage);

  const stageHead = el("div", "watch-stage-head");
  const stageTitle = el("strong", "watch-stage-title", "Pick a game");
  const stageTag = el("span", "watch-tag muted");
  stageHead.appendChild(stageTitle);
  stageHead.appendChild(stageTag);
  stage.appendChild(stageHead);

  const stripTop = el("div", "watch-strip");
  const topName = el("span", "watch-pname", "Black");
  const topClock = el("span", "watch-clock");
  stripTop.appendChild(topName);
  stripTop.appendChild(topClock);

  const boardBox = el("div", "watch-boardbox");
  const boardEl = el("div", "board watch-board");
  boardEl.setAttribute("role", "grid");
  boardEl.setAttribute("aria-label", "Spectator board");
  boardBox.appendChild(boardEl);

  const stripBottom = el("div", "watch-strip");
  const bottomName = el("span", "watch-pname", "White");
  const bottomClock = el("span", "watch-clock");
  stripBottom.appendChild(bottomName);
  stripBottom.appendChild(bottomClock);

  stage.appendChild(stripTop);
  stage.appendChild(boardBox);
  stage.appendChild(stripBottom);

  const controls = el("div", "watch-controls");
  const navFirst = button("watch-nav", "First", () => showAt(0), "First move");
  const navPrev = button("watch-nav", "Prev", () => showAt(replayAt - 1), "Previous move");
  const navNext = button("watch-nav", "Next", () => showAt(replayAt + 1), "Next move");
  const navLast = button("watch-nav", "Last", () => showAt(replayMoves.length), "Last move");
  const navPgn = button("watch-nav", "PGN", togglePgn, "Show the PGN");
  for (const b of [navFirst, navPrev, navNext, navLast, navPgn]) {
    b.disabled = true;
    controls.appendChild(b);
  }
  controls.hidden = true;
  stage.appendChild(controls);

  const movesBox = el("div", "watch-movesbox");
  const movesList = el("ol", "watch-moves");
  movesList.setAttribute("aria-label", "Moves");
  movesBox.appendChild(movesList);
  stage.appendChild(movesBox);

  const banner = el("p", "watch-banner");
  banner.hidden = true;
  stage.appendChild(banner);

  const pgnOut = el("pre", "watch-pgn");
  pgnOut.hidden = true;
  stage.appendChild(pgnOut);

  const board = new Board(boardEl, {}); // read only: canMove defaults to false
  board.set(chess.startPosition(), null);

  function movesPlaceholder(text) {
    movesList.textContent = "";
    const row = el("li", "watch-moverow muted");
    row.textContent = text;
    movesList.appendChild(row);
  }
  movesPlaceholder("Pick a live game or a settled one from the archive.");

  // ================================================================ side panel (right)

  const side = el("aside", "watch-col watch-side-col");
  const chatHead = el("div", "watch-panel-head");
  chatHead.appendChild(el("h3", null, "Game chat"));
  chatHead.appendChild(el("span", "watch-panel-note muted", "players only"));
  side.appendChild(chatHead);
  const chatRoot = el("div", "chat-slot");
  side.appendChild(chatRoot);

  const archHead = el("div", "watch-panel-head");
  archHead.appendChild(el("h3", null, "Archive"));
  const archNote = el("span", "watch-panel-note muted");
  archHead.appendChild(archNote);
  side.appendChild(archHead);
  const archList = el("ul", "watch-list");
  archList.setAttribute("aria-label", "Settled games");
  side.appendChild(archList);
  main.appendChild(side);

  let chatUI = null;

  function chatPlaceholder(text) {
    if (chatUI) {
      chatUI.destroy();
      chatUI = null;
    }
    chatRoot.textContent = "";
    const p = el("p", "chat-empty muted");
    p.textContent = text;
    chatRoot.appendChild(p);
  }
  chatPlaceholder("Chat runs live during games. Pick one to read along.");

  // ================================================================ replay on the stage

  let replayMoves = [];
  let replaySans = [];
  let replayPositions = [chess.startPosition()];
  let replayAt = 0;
  let pgnText = "";

  function togglePgn() {
    pgnOut.hidden = !pgnOut.hidden;
    if (!pgnOut.hidden && pgnText) pgnOut.textContent = pgnText;
  }

  function showAt(n) {
    if (!replayMoves.length) return;
    replayAt = Math.max(0, Math.min(replayMoves.length, n));
    board.set(replayPositions[replayAt], replayAt ? replayMoves[replayAt - 1] : null);
    for (const node of movesList.querySelectorAll(".watch-mv")) {
      const at = Number(node.dataset.at);
      node.classList.toggle("cur", at === replayAt);
      if (at === replayAt && node.scrollIntoView) node.scrollIntoView({ block: "nearest" });
    }
    navFirst.disabled = navPrev.disabled = replayAt === 0;
    navNext.disabled = navLast.disabled = replayMoves.length === replayAt;
    navPgn.disabled = false;
    stageTag.textContent = `ply ${replayAt} of ${replayMoves.length}`;
  }

  function renderMoveList(sans, clickable) {
    movesList.textContent = "";
    for (let i = 0; i < sans.length; i += 2) {
      const row = el("li", "watch-moverow");
      row.appendChild(el("span", "watch-mvno", String(i / 2 + 1) + "."));
      for (let j = 0; j < 2; j++) {
        if (i + j >= sans.length) break;
        const san = el("span", "watch-mv");
        san.textContent = sans[i + j];
        san.dataset.at = String(i + j + 1);
        if (clickable) {
          san.classList.add("watch-mv-link");
          san.addEventListener("click", () => showAt(i + j + 1));
        }
        row.appendChild(san);
      }
      movesList.appendChild(row);
    }
    movesList.scrollTop = movesList.scrollHeight;
  }

  function showReplay(moves, title, tags) {
    stopStream();
    replayMoves = moves.slice();
    replaySans = [];
    replayPositions = [chess.startPosition()];
    let pos = chess.startPosition();
    for (const mv of moves) {
      replaySans.push(chess.toSAN(pos, mv));
      const r = chess.tryMove(pos, mv);
      pos = r ? r.pos : pos;
      replayPositions.push(pos);
    }
    pgnText = chess.pgn(moves, tags || {});
    pgnOut.hidden = true;
    pgnOut.textContent = "";
    stageTitle.textContent = title;
    stageTag.textContent = "replay";
    banner.hidden = true;
    controls.hidden = false;
    topName.textContent = "Black";
    bottomName.textContent = "White";
    topClock.textContent = "";
    bottomClock.textContent = "";
    topClock.classList.remove("run", "low");
    bottomClock.classList.remove("run", "low");
    renderMoveList(replaySans, true);
    showAt(replayMoves.length);
    chatPlaceholder("Chat runs live during games.");
  }

  async function openArchiveGame(g) {
    const w = await safeHandle(data.handleOf(g.whiteId));
    const b = await safeHandle(data.handleOf(g.blackId));
    stageTitle.textContent = `Reading the transcript for ${nameOf(w)} vs ${nameOf(b)}`;
    stageTag.textContent = "chain";
    const moves = await data.gameMoves(g);
    if (!alive) return;
    const result = RESULT_TEXT[g.result] || "*";
    showReplay(moves, `Replay: ${nameOf(w)} vs ${nameOf(b)}, ${result}`, {
      Event: "Asura Gambit Pit",
      Site: "BNB Chain",
      White: nameOf(w),
      Black: nameOf(b),
      Result: result,
      TimeControl: `${g.baseSeconds}+${g.incrementSeconds}`,
      GameId: g.gameId,
    });
    banner.hidden = false;
    banner.textContent = `${result} by ${chess.REASON_TEXT[g.reason] || "settlement"}`;
  }

  async function loadArchive() {
    archNote.textContent = "loading";
    skeletons(archList, 3);
    if (!data.live()) {
      archList.textContent = "";
      archNote.textContent = "";
      const row = el("li", "watch-row muted");
      row.textContent = "The archive opens when the contracts are live.";
      archList.appendChild(row);
      return;
    }
    try {
      const list = await data.recentGames(20);
      if (!alive) return;
      archList.textContent = "";
      archNote.textContent = list.length ? `${list.length} settled` : "";
      if (!list.length) {
        const row = el("li", "watch-row muted");
        row.textContent = "No settled games yet.";
        archList.appendChild(row);
        return;
      }
      for (const g of list) {
        const row = el("li", "watch-row");
        const b = button("watch-game arch", "", () => {
          openArchiveGame(g).catch((e) => {
            stageTitle.textContent = "Could not read that game";
            stageTag.textContent = String(e.message || e);
          });
        });
        const names = el("span", "watch-names");
        const meta = el("span", "watch-meta");
        names.textContent = "reading";
        meta.textContent = `${P.CATEGORIES[P.categoryOf(g.mode, g.baseSeconds, g.incrementSeconds)]}, ${plyWord(g.plies)}`;
        b.appendChild(names);
        b.appendChild(meta);
        row.appendChild(b);
        archList.appendChild(row);
        Promise.all([safeHandle(data.handleOf(g.whiteId)), safeHandle(data.handleOf(g.blackId))]).then(([w, bl]) => {
          if (!alive || !row.isConnected) return;
          names.textContent = `${nameOf(w)} vs ${nameOf(bl)} ${(RESULT_TEXT[g.result] || "*").trim()}`;
        });
      }
    } catch (e) {
      if (!alive) return;
      archList.textContent = "";
      const row = el("li", "watch-row muted");
      row.textContent = "Could not read the archive: " + (e.message || e);
      archList.appendChild(row);
      archNote.textContent = "";
    }
  }
  loadArchive();

  // ================================================================ spectate a live game

  let liveSession = null;
  let stream = null;

  function setStrips(names) {
    bottomName.textContent = names[0];
    topName.textContent = names[1];
  }

  function sansOfPlies(plies) {
    const out = [];
    let pos = chess.startPosition();
    for (const p of plies) {
      out.push(chess.toSAN(pos, p.move));
      const r = chess.tryMove(pos, p.move);
      pos = r ? r.pos : pos;
    }
    return out;
  }

  function drawBoard(animate, capture) {
    const n = liveSession.plies.length;
    const last = n ? liveSession.plies[n - 1].move : null;
    board.set(liveSession.position, last);
    if (animate && last !== null && !reduceMotion) {
      const to = chess.toOf(last);
      for (const cell of board.cells) {
        if (cell._sq === to) {
          cell.classList.add(capture ? "watch-cap" : "watch-arrive");
          later(() => cell.classList.remove("watch-cap", "watch-arrive"), 500);
          break;
        }
      }
    }
    renderMoveList(sansOfPlies(liveSession.plies), false);
  }

  function drawResultBanner() {
    const r = liveSession.result;
    if (r) {
      banner.hidden = false;
      banner.textContent = `${RESULT_TEXT[r.result] || "*"} by ${chess.REASON_TEXT[r.reason] || "agreement"}`;
      return;
    }
    const st = liveSession.status();
    if (st.over) {
      banner.hidden = false;
      banner.textContent = `${RESULT_TEXT[st.result] || "*"} by ${chess.REASON_TEXT[st.reason] || "the rules"}`;
      return;
    }
    banner.hidden = true;
  }

  function drawClocks() {
    if (!liveSession) return;
    if (!liveSession.live) {
      topClock.textContent = "per move";
      bottomClock.textContent = "per move";
      topClock.classList.remove("run", "low");
      bottomClock.classList.remove("run", "low");
      return;
    }
    const turn = liveSession.turn;
    const over = liveSession.status().over || !!liveSession.result;
    for (const [side, node] of [[0, bottomClock], [1, topClock]]) {
      const ms = liveSession.clockOf(side);
      node.textContent = fmtClock(ms);
      node.classList.toggle("run", !over && turn === side && liveSession.started);
      node.classList.toggle("low", ms < 20000);
    }
  }

  function handleEvent(raw) {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (!m || !liveSession) return;
    try {
      if (m.type === "setupSig") {
        liveSession.addSetupSignature(Number(m.side), m.sig);
        stageTag.textContent = liveSession.started ? "live" : "waiting for signatures";
      } else if (m.type === "move") {
        if (Number(m.ply) === liveSession.plies.length + 1) {
          const mv = Number(m.move);
          const capture = liveSession.position.sq[chess.toOf(mv)] !== 0;
          liveSession.receiveMove(m);
          drawBoard(true, capture);
        }
      } else if (m.type === "result") {
        for (const side of [0, 1]) {
          try {
            liveSession.receiveResult(m, side);
          } catch {}
        }
      } else if (m.type === "chat") {
        if (chatUI) chatUI.receive(m);
      } else if (m.type === "offer") {
        const who = Number(m.side) === 0 ? bottomName.textContent : topName.textContent;
        if (["draw", "abort", "rematch"].includes(m.what)) {
          stageTag.textContent = `${who} offers ${m.what === "draw" ? "a draw" : m.what === "abort" ? "an abort" : "a rematch"}`;
        }
      } else if (m.type === "chain") {
        stageTag.textContent = "on chain: " + (m.what || "update");
      }
    } catch {}
    drawResultBanner();
    drawClocks();
  }

  function stopStream() {
    if (stream) {
      stream.close();
      stream = null;
    }
    liveSession = null;
  }

  async function spectate(summary, row) {
    if (!alive) return;
    for (const other of liveList.querySelectorAll(".watch-row.on")) other.classList.remove("on");
    if (row) row.classList.add("on");
    stopStream();
    if (chatUI) {
      chatUI.destroy();
      chatUI = null;
    }
    let session;
    try {
      session = new GameSession({ setup: summary.setup, chainId, arena, me: null });
    } catch (e) {
      stageTitle.textContent = "This game cannot be verified here";
      stageTag.textContent = String(e.message || e);
      return;
    }
    liveSession = session;
    stageTitle.textContent = "Connecting to the game";
    stageTag.textContent = "opening stream";
    controls.hidden = true;
    pgnOut.hidden = true;
    banner.hidden = true;

    const names = ["White", "Black"];
    setStrips(names);
    topClock.textContent = "";
    bottomClock.textContent = "";
    chatRoot.textContent = "";
    chatUI = mountChat(chatRoot, { session, readOnly: true, names });
    Promise.all([handleOfWallet(summary.setup.white), handleOfWallet(summary.setup.black)]).then(([w, b]) => {
      if (!alive || liveSession !== session) return;
      const resolved = [nameOf(w), nameOf(b)];
      setStrips(resolved);
      if (chatUI) chatUI.setNames(resolved);
      stageTitle.textContent = `Live: ${resolved[0]} vs ${resolved[1]}`;
    });

    drawBoard(false, false);
    drawClocks();
    drawResultBanner();

    stream = new EventSource(`${base}/api/events?channel=game:${session.gameId}`);
    stream.onmessage = (e) => handleEvent(e.data);
    stream.onopen = () => {
      if (alive && liveSession === session) stageTag.textContent = session.started ? "live" : "waiting for signatures";
    };
    stream.onerror = () => {
      if (alive && liveSession === session) stageTag.textContent = "stream interrupted, retrying";
    };
  }

  every(() => {
    if (liveSession) drawClocks();
  }, 250);

  function onKey(e) {
    if (!replayMoves.length) return;
    const step = ARROWS[e.key];
    if (!step) return;
    const tag = document.activeElement ? document.activeElement.tagName : "";
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    e.preventDefault();
    showAt(replayAt + step);
  }
  document.addEventListener("keydown", onKey);

  function destroy() {
    alive = false;
    stopStream();
    if (chatUI) {
      chatUI.destroy();
      chatUI = null;
    }
    for (const t of timers) clearTimeout(t);
    for (const t of timers) clearInterval(t);
    timers.clear();
    document.removeEventListener("keydown", onKey);
  }

  return { destroy };
}
