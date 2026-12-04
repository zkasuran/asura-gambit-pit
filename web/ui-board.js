// Board component: click-to-move with legal targets, last move and check highlights, flip,
// promotion picker. Renders with textContent only (no HTML injection).
import * as chess from "./lib/chess.js";
import { pieceSVG } from "./pieces.js";

const NAMES = { 1: "pawn", 2: "knight", 3: "bishop", 4: "rook", 5: "queen", 6: "king" };

export class Board {
  /// @param el       container element
  /// @param o.onMove (move) => void, called with a legal encoded move
  /// @param o.canMove () => boolean, whether the user may move now
  constructor(el, o = {}) {
    this.el = el;
    this.onMove = o.onMove || (() => {});
    this.canMove = o.canMove || (() => false);
    this.flipped = false;
    this.pos = chess.startPosition();
    this.last = null;
    this.selected = null;
    this.targets = [];
    this.cells = [];
    this.promo = document.getElementById("promoPicker");
    this.build();
    this.render();
  }

  build() {
    this.el.textContent = "";
    this.cells = [];
    for (let i = 0; i < 64; i++) {
      const c = document.createElement("button");
      c.type = "button";
      c.className = "sq";
      c.addEventListener("click", () => this.click(c._sq));
      this.el.appendChild(c);
      this.cells.push(c);
    }
  }

  set(pos, last = null) {
    this.pos = pos;
    this.last = last;
    this.selected = null;
    this.targets = [];
    this.render();
  }

  flip() {
    this.flipped = !this.flipped;
    this.render();
  }

  render() {
    const check = chess.inCheck(this.pos) ? (this.pos.side === 0 ? this.pos.wk : this.pos.bk) : -1;
    for (let i = 0; i < 64; i++) {
      const row = Math.floor(i / 8);
      const col = i % 8;
      const sq = this.flipped ? (row * 8) + (7 - col) : (7 - row) * 8 + col;
      const c = this.cells[i];
      c._sq = sq;
      const p = this.pos.sq[sq];
      const dark = ((sq >> 3) + (sq & 7)) % 2 === 0;
      let cls = "sq " + (dark ? "d" : "l");
      if (this.last && (sq === chess.fromOf(this.last) || sq === chess.toOf(this.last))) cls += " last";
      if (sq === this.selected) cls += " sel";
      if (this.targets.includes(sq)) cls += p ? " cap" : " dot";
      if (sq === check) cls += " check";
      c.className = cls;
      c.textContent = "";
      if (p) c.appendChild(pieceSVG(p));
      c.setAttribute("aria-label", chess.squareName(sq) + (p ? ` ${p >> 3 ? "black" : "white"} ${NAMES[p & 7]}` : ""));
    }
  }

  click(sq) {
    if (!this.canMove()) return;
    const p = this.pos.sq[sq];
    if (this.selected !== null && this.targets.includes(sq)) {
      const from = this.selected;
      const moves = chess.legalMoves(this.pos).filter((m) => chess.fromOf(m) === from && chess.toOf(m) === sq);
      this.selected = null;
      this.targets = [];
      if (moves.length > 1) return this.pickPromotion(moves);
      this.render();
      return this.onMove(moves[0]);
    }
    if (p && p >> 3 === this.pos.side) {
      this.selected = sq;
      this.targets = chess.legalMoves(this.pos).filter((m) => chess.fromOf(m) === sq).map(chess.toOf);
    } else {
      this.selected = null;
      this.targets = [];
    }
    this.render();
  }

  pickPromotion(moves) {
    const box = this.promo;
    box.textContent = "";
    const side = this.pos.side;
    for (const t of [5, 4, 3, 2]) {
      const mv = moves.find((m) => chess.promoOf(m) === t);
      if (mv === undefined) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.appendChild(pieceSVG(t | (side << 3)));
      b.setAttribute("aria-label", "Promote to " + NAMES[t]);
      b.addEventListener("click", () => {
        box.hidden = true;
        this.render();
        this.onMove(mv);
      });
      box.appendChild(b);
    }
    box.hidden = false;
    box.querySelector("button").focus();
  }
}
