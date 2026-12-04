// Home scene, category menus and the shared scene transition.
import * as chess from "./lib/chess.js";
import { pieceSVG } from "./pieces.js";

const GAMBITS = [
  {
    name: "King's Gambit Accepted",
    gives: "a pawn for open lines and a fast attack",
    moves: ["e4", "e5", "f4", "exf4", "Nf3", "g5", "h4"],
    offerAt: 2, offer: "f4", acceptedAt: 3,
  },
  {
    name: "Queen's Gambit",
    gives: "a wing pawn for the centre and quick development",
    moves: ["d4", "d5", "c4", "e6", "Nc3", "Nf6", "Bg5"],
    offerAt: 2, offer: "c4", acceptedAt: -1,
  },
  {
    name: "Evans Gambit",
    gives: "a pawn for time, open lines and the initiative",
    moves: ["e4", "e5", "Nf3", "Nc6", "Bc4", "Bc5", "b4", "Bxb4", "c3"],
    offerAt: 6, offer: "b4", acceptedAt: 7,
  },
];

const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
const statAnimations = new WeakMap();
const isReduced = () => mediaQuery.matches;

function listen(target, type, fn, options) {
  target.addEventListener(type, fn, options);
  return () => target.removeEventListener(type, fn, options);
}

function animateStat(id, value) {
  if (value === undefined || value === null || !Number.isFinite(Number(value))) return;
  const node = document.getElementById(id);
  if (!node) return;
  const target = Math.max(0, Math.floor(Number(value)));
  const previous = statAnimations.get(node);
  if (previous) cancelAnimationFrame(previous);
  if (isReduced()) {
    node.textContent = target.toLocaleString();
    node.dataset.value = String(target);
    statAnimations.delete(node);
    return;
  }
  const from = Number(node.dataset.value || 0);
  const started = performance.now();
  const tick = (now) => {
    const t = Math.min(1, (now - started) / 850);
    const current = Math.round(from + (target - from) * (1 - Math.pow(1 - t, 3)));
    node.textContent = current.toLocaleString();
    node.dataset.value = String(current);
    if (t < 1) statAnimations.set(node, requestAnimationFrame(tick));
    else statAnimations.delete(node);
  };
  statAnimations.set(node, requestAnimationFrame(tick));
}

/// Missing values leave only the label. No activity figures are invented here.
export function setStats({ players, games, gambits } = {}) {
  animateStat("heroPlayers", players);
  animateStat("heroGames", games);
  animateStat("heroGambits", gambits);
}

class HeroBoard {
  constructor(el, captionEl) {
    this.el = el;
    this.captionEl = captionEl;
    this.squares = [];
    this.pieces = new Map();
    this.timers = new Set();
    this.frames = new Set();
    this.running = true;
    this.cursor = 0;
    this.buildSquares();
    this.buildCaption();
  }

  buildSquares() {
    this.el.textContent = "";
    const grid = document.createElement("div");
    grid.className = "hero-squares";
    grid.setAttribute("aria-hidden", "true");
    for (let row = 0; row < 8; row++) {
      for (let file = 0; file < 8; file++) {
        const square = (7 - row) * 8 + file;
        const cell = document.createElement("div");
        const dark = ((square >> 3) + (square & 7)) % 2;
        cell.className = "hero-square " + (dark ? "d" : "l");
        grid.appendChild(cell);
        this.squares[square] = cell;
      }
    }
    this.layer = document.createElement("div");
    this.layer.className = "hero-pieces";
    this.layer.setAttribute("aria-hidden", "true");
    this.el.append(grid, this.layer);
  }

  buildCaption() {
    this.captionEl.textContent = "";
    const dot = document.createElement("span");
    dot.className = "live-dot";
    dot.setAttribute("aria-hidden", "true");
    this.captionText = document.createElement("span");
    this.captionText.className = "caption-text";
    this.captionEl.append(dot, this.captionText);
  }

  later(fn, ms) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.running) fn();
    }, ms);
    this.timers.add(timer);
  }

  frame(fn) {
    const frame = requestAnimationFrame(() => {
      this.frames.delete(frame);
      if (this.running) fn();
    });
    this.frames.add(frame);
  }

  afterPaint(fn) {
    this.frame(() => this.frame(fn));
  }

  place(piece, square) {
    piece.style.setProperty("--x", String(square & 7));
    piece.style.setProperty("--y", String(7 - (square >> 3)));
  }

  render(pos) {
    this.layer.textContent = "";
    this.pieces.clear();
    for (const square of this.squares) square.classList.remove("last");
    for (let square = 0; square < 64; square++) {
      const code = pos.sq[square];
      if (!code) continue;
      const piece = document.createElement("div");
      piece.className = "hero-piece";
      piece.dataset.code = String(code);
      piece.appendChild(pieceSVG(code));
      this.place(piece, square);
      this.layer.appendChild(piece);
      this.pieces.set(square, piece);
    }
  }

  setCaption(gambit) {
    this.captionText.textContent = gambit.name + " gives " + gambit.gives + ".";
    this.captionEl.classList.remove("caption-in");
    if (!isReduced()) this.afterPaint(() => this.captionEl.classList.add("caption-in"));
  }

  offerAt(gambit, square) {
    const pawn = this.pieces.get(square);
    if (pawn && pawn.dataset.code === "1") pawn.classList.add("offered");
    this.el.setAttribute("aria-label", gambit.name + ", gambit pawn offered");
  }

  clearOffers() {
    for (const piece of this.pieces.values()) piece.classList.remove("offered");
  }

  finalPosition(gambit) {
    let pos = chess.startPosition();
    for (const san of gambit.moves) {
      const move = chess.fromSAN(pos, san);
      const result = move === null ? null : chess.tryMove(pos, move);
      if (!result) break;
      pos = result.pos;
    }
    return pos;
  }

  applyMove(pos, move, result) {
    const from = chess.fromOf(move);
    const to = chess.toOf(move);
    const moving = this.pieces.get(from);
    if (!moving) return;
    for (const square of this.squares) square.classList.remove("last");
    this.squares[from].classList.add("last");
    this.squares[to].classList.add("last");

    const code = pos.sq[from];
    const enPassant = (code & 7) === 1 && !pos.sq[to] && (from & 7) !== (to & 7);
    const captureSquare = enPassant ? (pos.side === 0 ? to - 8 : to + 8) : to;
    const victim = result.capture ? this.pieces.get(captureSquare) : null;
    if (victim) {
      this.pieces.delete(captureSquare);
      victim.classList.remove("offered", "moved");
      victim.classList.add("captured");
      this.later(() => victim.remove(), 400);
    }

    this.pieces.delete(from);
    this.pieces.set(to, moving);
    this.place(moving, to);
    moving.classList.remove("moved");
    if (!isReduced()) this.afterPaint(() => moving.classList.add("moved"));

    const promoted = chess.promoOf(move);
    if (promoted) {
      moving.dataset.code = String(promoted | (pos.side << 3));
      moving.textContent = "";
      moving.appendChild(pieceSVG(promoted | (pos.side << 3)));
    }
    if ((code & 7) === 6 && Math.abs((to & 7) - (from & 7)) === 2) {
      const rookFrom = to > from ? from + 3 : from - 4;
      const rookTo = to > from ? from + 1 : from - 1;
      const rook = this.pieces.get(rookFrom);
      if (rook) {
        this.pieces.delete(rookFrom);
        this.pieces.set(rookTo, rook);
        this.place(rook, rookTo);
      }
    }
  }

  start(gambit) {
    if (!this.running) return;
    this.setCaption(gambit);
    if (isReduced()) {
      this.render(this.finalPosition(gambit));
      if (gambit.acceptedAt < 0) this.offerAt(gambit, chess.squareOf(gambit.offer));
      this.later(() => this.next(), 4000);
      return;
    }
    this.render(chess.startPosition());
    this.el.setAttribute("aria-label", gambit.name + " demonstration");
    this.el.classList.remove("switching");
    this.frame(() => this.el.classList.add("switching"));
    this.later(() => this.el.classList.remove("switching"), 380);
    this.playMoves(gambit, chess.startPosition(), 0);
  }

  playMoves(gambit, pos, ply) {
    if (!this.running) return;
    if (ply >= gambit.moves.length) {
      this.later(() => this.finish(), 2500);
      return;
    }
    const move = chess.fromSAN(pos, gambit.moves[ply]);
    const result = move === null ? null : chess.tryMove(pos, move);
    if (!result) {
      this.later(() => this.finish(), 2500);
      return;
    }
    if (ply === gambit.offerAt) this.offerAt(gambit, chess.fromOf(move));
    if (ply === gambit.acceptedAt) this.clearOffers();
    this.applyMove(pos, move, result);
    this.later(() => this.playMoves(gambit, result.pos, ply + 1), 900);
  }

  finish() {
    this.el.classList.add("switching");
    this.later(() => {
      this.el.classList.remove("switching");
      this.next();
    }, 360);
  }

  next() {
    this.cursor = (this.cursor + 1) % GAMBITS.length;
    this.start(GAMBITS[this.cursor]);
  }

  stop() {
    this.running = false;
    for (const timer of this.timers) clearTimeout(timer);
    for (const frame of this.frames) cancelAnimationFrame(frame);
    this.timers.clear();
    this.frames.clear();
    this.pieces.clear();
  }
}

/// Mount the gambit player, piece icons and the six-piece parallax field.
export function mountHome(root, { onNavigate } = {}) {
  const boardEl = root.querySelector("#heroBoard");
  const captionEl = root.querySelector("#heroCaption");
  if (!boardEl || !captionEl) return { destroy() {} };
  const offs = [];
  let board = null;
  let pointerFrame = 0;

  const startBoard = () => {
    if (board) board.stop();
    board = new HeroBoard(boardEl, captionEl);
    board.start(GAMBITS[0]);
  };
  for (const button of root.querySelectorAll(".hero-cta [data-view]")) {
    offs.push(listen(button, "click", (event) => {
      event.preventDefault();
      if (typeof onNavigate === "function") onNavigate(button.dataset.view);
      else location.hash = "#/" + button.dataset.view;
    }));
  }
  for (const slot of root.querySelectorAll(".step-piece[data-piece]")) {
    slot.textContent = "";
    slot.appendChild(pieceSVG(Number(slot.dataset.piece)));
  }

  const background = root.querySelector(".hero-bg");
  if (background) {
    background.textContent = "";
    for (const code of [14, 2, 6, 5, 10, 13]) {
      const piece = document.createElement("div");
      piece.className = "bg-piece";
      piece.appendChild(pieceSVG(code));
      background.appendChild(piece);
    }
  }

  const resetPointer = () => {
    root.style.setProperty("--px", "0");
    root.style.setProperty("--py", "0");
  };
  offs.push(listen(root, "pointermove", (event) => {
    if (isReduced() || event.pointerType === "touch") return;
    if (pointerFrame) cancelAnimationFrame(pointerFrame);
    pointerFrame = requestAnimationFrame(() => {
      pointerFrame = 0;
      const box = root.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const px = ((event.clientX - box.left) / box.width - .5) * 2;
      const py = ((event.clientY - box.top) / box.height - .5) * 2;
      root.style.setProperty("--px", Math.max(-1, Math.min(1, px)).toFixed(3));
      root.style.setProperty("--py", Math.max(-1, Math.min(1, py)).toFixed(3));
    });
  }, { passive: true }));
  offs.push(listen(root, "pointerleave", resetPointer));

  const handleMotionChange = () => {
    resetPointer();
    startBoard();
  };
  if (typeof mediaQuery.addEventListener === "function") {
    offs.push(listen(mediaQuery, "change", handleMotionChange));
  } else if (typeof mediaQuery.addListener === "function") {
    mediaQuery.addListener(handleMotionChange);
    offs.push(() => mediaQuery.removeListener(handleMotionChange));
  }
  let stagger = 0;
  for (const child of root.querySelectorAll(".hero-content > *")) {
    child.style.setProperty("--i", String(stagger++));
  }
  startBoard();

  return {
    destroy() {
      if (board) board.stop();
      board = null;
      if (pointerFrame) cancelAnimationFrame(pointerFrame);
      pointerFrame = 0;
      for (const off of offs) off();
      offs.length = 0;
    },
  };
}

/// Menus work with hover, focus and tap. Installation is idempotent.
export function wireMenu(nav) {
  if (!nav || nav.dataset.menuWired === "true") return;
  nav.dataset.menuWired = "true";
  const items = [...nav.querySelectorAll(".menu")];
  const triggers = items.map((item) => item.querySelector(".menu-trigger"));
  const closeOthers = (except = null) => {
    for (const item of items) {
      if (item === except) continue;
      item.classList.remove("open");
      item.querySelector(".menu-trigger")?.setAttribute("aria-expanded", "false");
    }
  };

  items.forEach((item, i) => {
    const trigger = triggers[i];
    if (!trigger) return;
    const setOpen = (open) => {
      if (open) closeOthers(item);
      item.classList.toggle("open", open);
      trigger.setAttribute("aria-expanded", String(open));
    };
    item.addEventListener("pointerenter", (event) => {
      if (event.pointerType !== "touch") setOpen(true);
    });
    item.addEventListener("pointerleave", (event) => {
      if (event.pointerType !== "touch" && !item.contains(document.activeElement)) setOpen(false);
    });
    trigger.addEventListener("focus", () => setOpen(true));
    trigger.addEventListener("click", () => setOpen(trigger.getAttribute("aria-expanded") !== "true"));
    trigger.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setOpen(true);
        item.querySelector("a")?.focus();
      } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        const step = event.key === "ArrowRight" ? 1 : -1;
        triggers[(i + step + triggers.length) % triggers.length]?.focus();
      }
    });
    item.addEventListener("focusout", (event) => {
      if (!item.contains(event.relatedTarget)) setOpen(false);
    });
    item.addEventListener("keydown", (event) => {
      // the trigger handles its own keys: without this, ArrowDown on it moved past the first link
      if (event.target === trigger) return;
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const links = [...item.querySelectorAll(".submenu a")];
      const at = links.indexOf(document.activeElement);
      if (at < 0) return;
      event.preventDefault();
      let next = at;
      if (event.key === "ArrowDown") next = (at + 1) % links.length;
      if (event.key === "ArrowUp") next = (at - 1 + links.length) % links.length;
      if (event.key === "Home") next = 0;
      if (event.key === "End") next = links.length - 1;
      links[next]?.focus();
    });
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const open = items.find((item) => item.classList.contains("open") || item.contains(document.activeElement));
    closeOthers();
    if (open) {
      const trigger = open.querySelector(".menu-trigger");
      trigger?.focus();
      open.classList.remove("open");
      trigger?.setAttribute("aria-expanded", "false");
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (nav.contains(event.target)) return;
    closeOthers();
    if (nav.contains(document.activeElement)) document.activeElement.blur();
  });
  nav.addEventListener("click", (event) => {
    if (!event.target.closest("a")) return;
    closeOthers();
    if (nav.contains(document.activeElement)) document.activeElement.blur();
  });
}

/// Restart the entrance on a scene that has just become visible.
export function playSceneEnter(section) {
  if (!section) return;
  section.classList.remove("scene-enter");
  if (isReduced()) return;
  void section.offsetWidth;
  section.classList.add("scene-enter");
  section.addEventListener("animationend", () => section.classList.remove("scene-enter"), { once: true });
}
