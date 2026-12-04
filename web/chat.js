// Game chat, shared by the play scene (you type) and the watch scene (spectators read).
// Every line shown is checked with GameSession.chatIsGenuine: clean text signed by that
// side's session key or wallet. Text only, through textContent, never any markup.
import * as P from "./lib/protocol.js";

const CHIPS = ["gg", "good luck", "nice move", "oops", "well played"];

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

const reduceQuery = globalThis.matchMedia ? globalThis.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };
const reduceMotion = !!(reduceQuery && reduceQuery.matches);

/**
 * @param root        element the chat mounts into (owned by this component)
 * @param o.session   a GameSession (its chatIsGenuine gates every line)
 * @param o.post      async fn(msg) that delivers a signed chat line to the relay
 * @param o.readOnly  true for spectators: no composer at all
 * @param o.names     [whiteName, blackName], already resolved, never an address
 */
export function mountChat(root, { session = null, post = null, readOnly = false, names = ["White", "Black"] } = {}) {
  if (!root) throw new Error("mountChat needs a root element");
  let alive = true;
  let currentNames = [names[0] || "White", names[1] || "Black"];
  const seen = [new Set(), new Set()]; // side -> seq numbers already shown
  const order = []; // { side, seq, nameEl, node } in DOM order
  let coolTimer = 0;

  root.textContent = "";
  root.classList.add("chat-host");

  const box = el("div", "chat");
  root.appendChild(box);

  const log = el("div", "chat-log");
  log.setAttribute("role", "log");
  log.setAttribute("aria-live", "polite");
  log.setAttribute("aria-label", "Game chat");
  box.appendChild(log);

  const empty = el("p", "chat-empty muted");
  empty.textContent = "No chat yet.";
  log.appendChild(empty);

  // ------------------------------------------------------------- display

  function mineOf(side) {
    return session && session.me !== null && session.me !== undefined && Number(session.me) === Number(side);
  }

  // Keep each side's lines in seq order: place the new line before the first line of
  // the same side that carries a higher seq, otherwise at the end.
  function place(item, node) {
    for (let i = 0; i < order.length; i++) {
      if (order[i].side === item.side && order[i].seq > item.seq) {
        log.insertBefore(node, order[i].node);
        order.splice(i, 0, item);
        return;
      }
    }
    log.appendChild(node);
    order.push(item);
  }

  function addLine(msg) {
    const side = Number(msg.side);
    empty.hidden = true;
    const node = el("div", "chat-line " + (side === 0 ? "chat-w" : "chat-b"));
    if (mineOf(side)) node.classList.add("chat-mine");
    const who = el("span", "chat-who");
    who.textContent = currentNames[side];
    const body = el("span", "chat-text");
    body.textContent = String(msg.text);
    node.appendChild(who);
    node.appendChild(body);
    const item = { side, seq: Number(msg.seq), nameEl: who, node };
    place(item, node);
    if (!reduceMotion) node.classList.add("chat-in");
    log.scrollTop = log.scrollHeight;
    return true;
  }

  /** Show one relay chat message if it is genuine. Returns true when it was added. */
  function receive(msg) {
    if (!alive || !msg || !session || typeof session.chatIsGenuine !== "function") return false;
    if (!session.chatIsGenuine(msg)) return false;
    const side = Number(msg.side);
    const seq = Number(msg.seq);
    if (side !== 0 && side !== 1) return false;
    if (seen[side].has(seq)) return false;
    seen[side].add(seq);
    return addLine(msg);
  }

  function setNames(next) {
    if (!Array.isArray(next) || next.length < 2) return;
    currentNames = [next[0] || "White", next[1] || "Black"];
    for (const item of order) item.nameEl.textContent = currentNames[item.side];
  }

  // ------------------------------------------------------------- composer

  let input = null;
  let counter = null;
  let sendBtn = null;
  let errLine = null;

  const canType = () =>
    !readOnly &&
    typeof post === "function" &&
    session &&
    session.me !== null &&
    session.me !== undefined &&
    typeof session.signChat === "function";

  function counterText() {
    const left = P.CHAT_MAX - input.value.length;
    counter.textContent = String(left);
    counter.classList.toggle("warn", left <= 0);
  }

  function note(text) {
    if (errLine) errLine.textContent = text || "";
  }

  // At most one line per second: the button rests for a second after every attempt.
  function cool() {
    if (!sendBtn) return;
    sendBtn.disabled = true;
    clearTimeout(coolTimer);
    coolTimer = setTimeout(() => {
      coolTimer = 0;
      if (alive && sendBtn) sendBtn.disabled = false;
    }, 1000);
  }

  async function send(chipText) {
    if (!alive || !input || !sendBtn || sendBtn.disabled) return;
    const text = P.cleanChat(chipText !== undefined ? chipText : input.value);
    if (!text) return note("Say something first.");
    cool();
    try {
      const msg = await session.signChat(text);
      await post(msg);
      if (!alive) return;
      receive(msg);
      input.value = "";
      counterText();
      note("");
    } catch (e) {
      if (alive) note("Not delivered: " + (e && e.message ? e.message : "the relay refused it"));
    }
  }

  if (canType()) {
    const composer = el("div", "chat-say");
    const row = el("div", "chat-row");
    input = el("input", "chat-input");
    input.type = "text";
    input.maxLength = P.CHAT_MAX;
    input.autocomplete = "off";
    input.placeholder = "Say something";
    input.setAttribute("aria-label", "Chat message");
    input.addEventListener("input", counterText);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        send();
      }
    });
    sendBtn = el("button", "chat-send");
    sendBtn.type = "button";
    sendBtn.textContent = "Send";
    sendBtn.addEventListener("click", () => send());
    row.appendChild(input);
    row.appendChild(sendBtn);
    composer.appendChild(row);

    const meta = el("div", "chat-meta");
    counter = el("span", "chat-counter");
    errLine = el("span", "chat-err");
    meta.appendChild(counter);
    meta.appendChild(errLine);
    composer.appendChild(meta);

    const chips = el("div", "chat-chips");
    for (const chip of CHIPS) {
      const b = el("button", "chat-chip");
      b.type = "button";
      b.textContent = chip;
      b.addEventListener("click", () => send(chip));
      chips.appendChild(b);
    }
    composer.appendChild(chips);

    box.appendChild(composer);
    counterText();
  } else if (!readOnly) {
    const hint = el("p", "chat-empty muted");
    hint.textContent = "Chat opens when you sit down at a game.";
    box.appendChild(hint);
  }

  function destroy() {
    alive = false;
    clearTimeout(coolTimer);
    coolTimer = 0;
  }

  return { receive, setNames, destroy };
}
