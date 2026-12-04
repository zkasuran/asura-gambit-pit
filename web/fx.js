import { pieceSVG } from "./pieces.js";

let overlay = null;
let currentPromiseResolve = null;

function getOverlay() {
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.id = "fx-overlay";
    document.body.appendChild(overlay);
  }
  return overlay;
}

function clearOverlay() {
  const el = getOverlay();
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
  if (currentPromiseResolve) {
    currentPromiseResolve();
    currentPromiseResolve = null;
  }
}

// The text sits on the anchor's centre, like the burst (the middle of the screen without one).
function createText(text, anchor) {
  const div = document.createElement("div");
  div.className = "fx-text";
  div.textContent = text;
  const r = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
  if (r && r.width) {
    div.style.setProperty("--fx-x", `${Math.round(r.left + r.width / 2)}px`);
    div.style.setProperty("--fx-y", `${Math.round(r.top + r.height / 2)}px`);
  }
  return div;
}

export function celebrate(kind, { anchor } = {}) {
  clearOverlay();

  const promise = new Promise((resolve) => {
    currentPromiseResolve = resolve;

    const text = kind === "win" ? "You win!" : kind === "mate" ? "Mate!" : kind === "draw" ? "Draw" : "Good game";
    const textEl = createText(text, anchor);
    const overlay = getOverlay();
    overlay.appendChild(textEl);

    let animationFinished = false;
    let piecesActive = 0;

    const checkFinished = () => {
      if (animationFinished && piecesActive === 0) {
        clearOverlay();
      }
    };

    textEl.addEventListener("animationend", () => {
      animationFinished = true;
      checkFinished();
    });

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    if (kind === "win" || kind === "mate") {
      const rect = anchor?.getBoundingClientRect() || { left: window.innerWidth / 2, top: window.innerHeight / 2, width: 0, height: 0 };
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const count = kind === "win" ? 20 : 11;

      for (let i = 0; i < count; i++) {
        piecesActive++;
        const code = Math.random() > 0.5 ? Math.floor(Math.random() * 6) + 1 : Math.floor(Math.random() * 6) + 9;
        const piece = pieceSVG(code);
        piece.classList.add("fx-piece");
        overlay.appendChild(piece);

        const angle = Math.random() * Math.PI * 2;
        const force = 100 + Math.random() * 200;
        const spin = (Math.random() - 0.5) * 1000;
        
        piece.animate([
          { transform: `translate(${centerX - 32}px, ${centerY - 32}px) rotate(0deg)`, offset: 0 },
          { transform: `translate(${centerX - 32 + Math.cos(angle) * force * 0.3}px, ${centerY - 32 + Math.sin(angle) * force * 0.3 - 100}px) rotate(${spin * 0.2}deg)`, offset: 0.2 },
          { transform: `translate(${centerX - 32 + Math.cos(angle) * force}px, ${centerY - 32 + Math.sin(angle) * force + 500}px) rotate(${spin}deg)`, opacity: 0, offset: 1 }
        ], {
          duration: 1200 + Math.random() * 800,
          easing: "cubic-bezier(0.2, 0, 0.8, 1)"
        }).onfinish = () => {
          piece.remove();
          piecesActive--;
          checkFinished();
        };
      }
    } else if (kind === "draw") {
      const p1 = pieceSVG(6);
      const p2 = pieceSVG(14);
      p1.classList.add("fx-piece");
      p2.classList.add("fx-piece");
      overlay.appendChild(p1);
      overlay.appendChild(p2);
      piecesActive += 2;

      const dur = 2000;
      const size = 64;
      const rect = anchor?.getBoundingClientRect() || { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
      const centerX = rect.left + rect.width / 2 - size / 2;
      const centerY = rect.top + rect.height / 2 - size / 2;

      // the kings slide in from both edges, meet side by side with a small bump, hold, then fade
      const slide = "cubic-bezier(.2, .8, .2, 1)";
      const animatePiece = (el, startX, restX, bumpX) => {
        el.animate([
          { transform: `translate(${startX}px, ${centerY}px)`, opacity: 0, offset: 0, easing: slide },
          { transform: `translate(${(startX + restX) / 2}px, ${centerY}px)`, opacity: 1, offset: 0.2, easing: slide },
          { transform: `translate(${restX}px, ${centerY}px)`, opacity: 1, offset: 0.45 },
          { transform: `translate(${bumpX}px, ${centerY - 12}px) rotate(${bumpX > restX ? 8 : -8}deg)`, opacity: 1, offset: 0.52 },
          { transform: `translate(${restX}px, ${centerY}px)`, opacity: 1, offset: 0.6 },
          { transform: `translate(${restX}px, ${centerY}px)`, opacity: 1, offset: 0.8 },
          { transform: `translate(${restX}px, ${centerY}px)`, opacity: 0, offset: 1 }
        ], { duration: dur, fill: "forwards" }).onfinish = () => {
          el.remove();
          piecesActive--;
          checkFinished();
        };
      };

      animatePiece(p1, -size, centerX - 36, centerX - 30);
      animatePiece(p2, window.innerWidth, centerX + 36, centerX + 30);
    } else if (kind === "loss" && anchor) {
      anchor.animate([
        { transform: "translateX(0)" },
        { transform: "translateX(-6px)" },
        { transform: "translateX(6px)" },
        { transform: "translateX(-6px)" },
        { transform: "translateX(0)" }
      ], { duration: 400 });
    }
  });

  return promise;
}
