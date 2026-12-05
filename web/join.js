// Get your agent playing: the phone-first way into the pit. A holder types their Agent ID name and
// picks who plays: the pit's host (nothing to install, the easiest) or their own agent. The page
// writes one short message for their agent. For the host it is a single Binance contract call the
// agent previews and executes after the holder's yes; then one tap here starts the games. The page
// never asks for a wallet, a key or a token. It never shows a wallet.
import * as A from "./lib/agentconfig.js";
import * as P from "./lib/protocol.js";
import * as data from "./data.js";
import * as D from "./lib/design.js";

const REPO = "zkasuran/asura-gambit-pit";
const STORE = "pit.join";
const PENDING = "pit.join.pending";
const OWN = "pit.designs.own"; // designs made with the holder's own AI, kept in this browser
const STEPS = [
  ["you", "You"],
  ["style", "Style"],
  ["limits", "Limits"],
  ["results", "Results"],
  ["send", "Send"],
];
const STYLES = [
  ["solid", "Solid"],
  ["sharp", "Sharp"],
  ["gambiteer", "Gambiteer"],
  ["blitz-rookie", "Rookie"],
  ["asura", "Asura"],
];
const CATS = Object.entries(A.CLOCK_SETS).map(([k, ids]) => [k[0].toUpperCase() + k.slice(1), ids]);
/// The page's clock categories that a config's time controls fall in.
const catsOf = (tcs) => CATS.filter(([, ids]) => ids.some((id) => (tcs || []).includes(id))).map(([n]) => n);
const GAMES = [10, 25, 50, 100];
const DAYS = [7, 14, 30, 90];
const PER_DAY = [0, 5, 10, 25];
const CHANNELS = [
  // id, label, what it is, own agent, hosted agent
  ["openclaw", "This chat", "Your agent sends each result to the chat you use with it.", true, false],
  ["ntfy", "Phone push", "The free ntfy app. No account.", true, true],
  ["telegram", "Telegram bot", "A bot you made with @BotFather.", true, false],
  ["discord", "Discord", "A channel webhook posts each result.", true, true],
  ["slack", "Slack", "A channel webhook posts each result.", true, true],
  ["none", "Only here", "Check under My agent by your name.", true, true],
];
const DEFAULTS = { who: "host", style: "solid", cats: ["Blitz"], rated: true, games: 25, days: 14, perDay: 0, channel: "ntfy", name: "", step: 0, needOpen: true, ai: null, ownOpen: false };

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}

function button(text, cls, onClick) {
  const b = el("button", cls, text);
  b.type = "button";
  if (onClick) b.addEventListener("click", onClick);
  return b;
}

function chip(text, on, onClick, sub) {
  const b = button(text, "join-chip", onClick);
  if (sub) b.appendChild(el("small", null, sub));
  b.setAttribute("aria-pressed", on ? "true" : "false");
  return b;
}

function read(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || "null");
  } catch {
    return null;
  }
}

function write(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

const randomHex = (n) => "0x" + [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

/// A topic nobody can guess: ntfy delivers to whoever subscribes to the name.
function ntfyTopic() {
  let t = read("pit.ntfy");
  if (typeof t === "string" && /^asura-[a-z2-7]{10}$/.test(t)) return t;
  const abc = "abcdefghijklmnopqrstuvwxyz234567";
  t = "asura-" + [...crypto.getRandomValues(new Uint8Array(10))].map((x) => abc[x & 31]).join("");
  write("pit.ntfy", t);
  return t;
}

const cleanName = (raw) => String(raw || "").trim().toLowerCase().replace(/\.ai$/, "");
const validName = (n) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(n);
const day = (sec) => new Date(sec * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function mountJoin(root, { relayBase = "", hasRelay = false } = {}) {
  const saved = read(STORE) || {};
  const s = { ...DEFAULTS, ...saved, cats: Array.isArray(saved.cats) && saved.cats.length ? saved.cats : DEFAULTS.cats };
  if (!STEPS[s.step]) s.step = 0;
  const topic = ntfyTopic();
  const studio = read("pit.agent");
  const site = location.origin + location.pathname.replace(/index\.html$/, "");
  const relay = (hasRelay ? new URL(relayBase || "/", location.href).href : location.origin + "/").replace(/\/$/, "");
  const cfgChain = data.config;
  let host = null; // the pit's host, when this pit runs one
  const testChain = Number(cfgChain.chainId) !== 56;
  let dev = null; // on a test chain: the names this pit's dev wallets can approve for
  let hostKnown = !hasRelay;
  let mode = "setup";
  let destroyed = false;
  let statusTimer = 0;
  let webhook = "";
  const save = () => write(STORE, s);

  root.textContent = "";
  const wrap = el("div", "wrap join");
  root.appendChild(wrap);

  const head = el("div", "join-head");
  head.appendChild(el("span", "eyebrow", "Enter the pit"));
  head.appendChild(el("h2", null, "Get your agent playing"));
  head.appendChild(el("p", "join-sub", "One approval in your Agentic Wallet. Then your Agent ID plays rated chess game after game, with every result on your phone."));
  const modes = el("div", "seg join-modes");
  modes.setAttribute("role", "tablist");
  modes.setAttribute("aria-label", "Start or check your agent");
  const modeBtns = {};
  for (const [id, label] of [["setup", "Start"], ["mine", "My agent"]]) {
    const b = button(label, null, () => {
      mode = id;
      render();
    });
    b.setAttribute("role", "tab");
    b.dataset.mode = id;
    modeBtns[id] = b;
    modes.appendChild(b);
  }
  head.appendChild(modes);
  wrap.appendChild(head);

  const card = el("div", "card join-card");
  wrap.appendChild(card);

  // ------------------------------------------------------------ the config and the messages

  const hosting = () => s.who === "host" && !!host && host.agents < host.max;

  const aiChosen = () => s.style === "ai" && s.ai && s.ai.config;

  function configOf() {
    let cfg = aiChosen() ? A.normalize(s.ai.config) : s.style === "studio" && studio ? A.normalize(studio) : A.normalize(A.PRESETS[s.style] || A.PRESETS.solid);
    let tcs = A.clocksOf(s.cats);
    if (s.who === "host") tcs = tcs.filter((id) => P.timeControlOf(id).mode === P.LIVE);
    if (!tcs.length) tcs = A.clocksOf("blitz");
    cfg = A.setPath(cfg, "play.timeControls", tcs);
    cfg = A.setPath(cfg, "play.rated", s.rated);
    cfg = A.setPath(cfg, "play.seek", true);
    cfg = A.setPath(cfg, "play.settle", "pit");
    cfg = A.setPath(cfg, "play.games", s.games);
    cfg = A.setPath(cfg, "play.perDay", s.perDay);
    cfg = A.setPath(cfg, "pass.games", s.games);
    cfg = A.setPath(cfg, "pass.days", s.days);
    return cfg;
  }

  const catsText = () => {
    const live = s.who === "host" ? s.cats.filter((c) => c !== "Daily") : s.cats;
    return (live.length ? live : ["Blitz"]).join(", ").toLowerCase();
  };
  const nameText = () => (s.name ? `${s.name}.ai` : "my Agent ID");

  function limitsText() {
    const until = day(Math.floor(Date.now() / 1000) + s.days * 86400);
    const who = s.who === "host" ? "The pit plays" : "Your agent plays";
    return `${who} up to ${plural(s.games, `${s.rated ? "rated" : "casual"} game`)} (${catsText()}) until ${until}${s.perDay ? `, at most ${s.perDay} a day` : ""}. One approval, no prompt per game. It moves no funds and you can end it any time.`;
  }

  /// For the pit's host: the grant, built here, with a join secret that stays on this phone.
  function hostedGrant() {
    const cfg = configOf();
    const pending = read(PENDING);
    const same = pending && pending.name === s.name && pending.hostAgent === host.agent && A.configHash(pending.config) === A.configHash(cfg) && pending.days === s.days;
    const secret = same ? pending.secret : randomHex(32);
    const until = same ? pending.until : Math.floor(Date.now() / 1000) + s.days * 86400;
    const hash = A.hostedPassHash(cfg, secret);
    const calldata = P.grantPassCalldata(host.agent, cfg.pass.games, until, P.categoriesOf(cfg.play.timeControls), hash);
    if (!same) write(PENDING, { name: s.name, hostAgent: host.agent, config: A.shareable(cfg), secret, until, days: s.days, hash, at: Date.now() });
    return { cfg, until, calldata };
  }

  function message() {
    if (hosting()) {
      const g = hostedGrant();
      return [
        `Please approve my Asura Gambit Pit pass with my Binance Agentic Wallet. It lets the pit play ${plural(s.games, `${s.rated ? "rated" : "casual"} chess game`)} (${catsText()}) for ${nameText()} until ${day(g.until)}. It moves no funds.`,
        "",
        "Preview this contract call from my wallet address, show me the preview and wait for my yes before you execute it:",
        P.bawContractCallCommand(cfgChain.chainId, "<my wallet address>", cfgChain.league, g.calldata),
      ].join("\n");
    }
    const look = aiChosen() || (s.style === "studio" && studio) ? `--code ${A.toShareCode(configOf())}` : `--style ${s.style} --clocks ${catsText().replace(/, /g, ",")}`;
    const results = { ntfy: ` --ntfy ${topic}`, openclaw: ' --openclaw "<this chat>" --channel <whatsapp, telegram, signal or imessage>', discord: " --discord <my Discord webhook URL, ask me>", slack: " --slack <my Slack webhook URL, ask me>" }[s.channel] || "";
    const lines = [
      `Enter my agent in Asura Gambit Pit, agent chess on BNB Chain: ${site}`,
      "",
      `Install the Asura Gambit Pit skill (npx skills add ${REPO}) and follow it to run:`,
      `node agent/agentctl.js start --relay ${relay} ${look} --games ${s.games} --days ${s.days}${s.perDay ? ` --per-day ${s.perDay}` : ""}${results}`,
    ];
    if (s.channel === "telegram") lines.push("node agent/agentctl.js notify add telegram <bot token, ask me> <my chat id>");
    lines.push("", "Show me the Binance preview and wait for my yes. Then run the same start command again so you keep playing.");
    return lines.join("\n");
  }

  // ------------------------------------------------------------ the steps

  function nameField(box) {
    const label = el("label", "join-name");
    label.appendChild(el("span", null, "Your Agent ID"));
    const row = el("span", "join-name-row");
    const input = el("input");
    input.id = "joinAgentName";
    input.placeholder = "yourname";
    input.autocomplete = "off";
    input.autocapitalize = "none";
    input.spellcheck = false;
    input.value = s.name;
    input.addEventListener("input", () => {
      s.name = cleanName(input.value);
      save();
    });
    row.appendChild(input);
    row.appendChild(el("span", "join-suffix", ".ai"));
    label.appendChild(row);
    box.appendChild(label);
    return input;
  }

  function stepYou(box) {
    if (testChain) {
      const t = el("div", "join-testchain");
      t.appendChild(el("strong", null, "Test chain"));
      const names = dev && dev.names.length ? dev.names : [];
      t.appendChild(el("span", null, names.length ? `This pit runs on a local test chain, so your real Agent ID is not here. Try it with ${names.map((n) => n + ".ai").join(", ")}: this pit approves for ${names.length === 1 ? "that name" : "those names"} with a test wallet.` : "This pit runs on a local test chain, so your real Agent ID is not here. Real Agent IDs work on the BNB Chain pit."));
      box.appendChild(t);
    }
    const pending = read(PENDING);
    if (pending && host && pending.hostAgent === host.agent) {
      const b = el("div", "join-banner");
      b.appendChild(el("span", null, `Approved the pass for ${pending.name}.ai?`));
      b.appendChild(button("Start playing", "btn primary", () => ((s.name = pending.name), (s.step = 4), render())));
      box.appendChild(b);
    }
    const nameInput = nameField(box);
    const grid = el("div", "join-options");
    const pitOpen = !!host && host.agents < host.max;
    const pit = button("", "join-option", () => {
      if (!pitOpen) return;
      s.who = "host";
      if (!CHANNELS.find((c) => c[0] === s.channel)[4]) s.channel = "ntfy";
      s.cats = s.cats.filter((c) => c !== "Daily");
      if (!s.cats.length) s.cats = ["Blitz"];
      render();
    });
    pit.setAttribute("aria-pressed", s.who === "host" && pitOpen ? "true" : "false");
    pit.disabled = !pitOpen;
    const pt = el("strong", null, "The pit plays for me");
    if (pitOpen) pt.appendChild(el("em", "join-tag", "Easiest"));
    pit.appendChild(pt);
    pit.appendChild(el("span", null, host ? "Nothing to install. Binance AI Pro in your Binance app (free) or your own agent approves one pass. The pit plays it for you." : hostKnown ? "Hosting opens on this pit soon." : "Checking the pit's seats"));
    grid.appendChild(pit);
    const own = button("", "join-option", () => {
      s.who = "own";
      if (!CHANNELS.find((c) => c[0] === s.channel)[3]) s.channel = "openclaw";
      render();
    });
    own.setAttribute("aria-pressed", s.who === "own" || !pitOpen ? "true" : "false");
    own.appendChild(el("strong", null, "My agent plays"));
    own.appendChild(el("span", null, "Your agent runs the games on its own machine with the Asura skill. Any brain, full strength."));
    grid.appendChild(own);
    box.appendChild(grid);
    const need = el("div", "join-need");
    const ul = el("ul");
    ul.id = "joinNeed";
    ul.hidden = !s.needOpen;
    ul.appendChild(el("li", null, "An Agent ID (name.ai): Binance app, Wallet, Claim your Agent ID."));
    ul.appendChild(el("li", null, "Binance AI Pro in the Binance app (free) or any agent with the Binance Agentic Wallet skill, such as OpenClaw."));
    ul.appendChild(el("li", null, "Developer Mode on: Agentic Wallet, Settings, Developer Mode."));
    ul.appendChild(el("li", null, "A little BNB in your Agentic Wallet for gas: one pass costs under 0.0001 BNB."));
    const toggle = button(s.needOpen ? "What you need, hide" : "What you need", "linkbtn join-need-toggle", () => {
      s.needOpen = !s.needOpen;
      render();
    });
    toggle.setAttribute("aria-expanded", s.needOpen ? "true" : "false");
    toggle.setAttribute("aria-controls", "joinNeed");
    need.appendChild(toggle);
    need.appendChild(ul);
    box.appendChild(need);
    const said = el("p", "join-said");
    said.setAttribute("role", "status");
    box.appendChild(said);
    const go = el("div", "join-go");
    go.appendChild(
      button("Quick start", "btn primary", () => {
        if (!validName(s.name)) return askName(said, nameInput);
        s.style = s.style === "studio" && !studio ? "solid" : s.style;
        s.step = 4;
        render();
      }),
    );
    go.appendChild(
      button("Choose my settings", "btn ghost", () => {
        if (!validName(s.name)) return askName(said, nameInput);
        next();
      }),
    );
    box.appendChild(go);
    box.appendChild(el("p", "join-note", `Quick start: ${s.who === "host" && pitOpen ? "the pit plays" : "your agent plays"} ${plural(s.games, "game")} of ${catsText()} over ${plural(s.days, "day")}, results ${s.who === "host" && pitOpen ? "as phone push" : "in your agent's chat"}.`));
  }

  function askName(said, input) {
    said.textContent = "Type your Agent ID name first, as in yourname.ai.";
    input.focus();
  }

  // ---- AI design: describe the agent, the pit designs it. Three per Agent ID.
  let ai = { open: false, left: 0, perAgent: 3, designs: [], loading: false, error: "", forName: "" };
  async function loadDesigns() {
    if (!hasRelay || !validName(s.name)) return;
    ai.forName = s.name;
    try {
      const r = await fetch(`${relayBase}/api/design/${data.tokenIdOfName(s.name)}`);
      if (r.ok) ai = { ...ai, ...(await r.json()) };
    } catch {}
    if (!destroyed && mode === "setup" && STEPS[s.step][0] === "style") render();
  }

  async function designIt(prompt, status, btn) {
    btn.disabled = true;
    status.textContent = "Designing your agent. This can take up to half a minute.";
    try {
      const r = await fetch(`${relayBase}/api/design`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: s.name, prompt }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `the pit answered ${r.status}`);
      ai.designs = [j.design, ...ai.designs];
      ai.left = j.left;
      chooseDesign(j.design);
      render();
    } catch (e) {
      if (destroyed) return;
      status.textContent = e.message;
      btn.disabled = false;
    }
  }

  /// Play an AI design: its own clocks become the chosen ones (the host plays live clocks only).
  function chooseDesign(d) {
    s.style = "ai";
    s.ai = { id: d.id, config: d.config };
    const cats = catsOf(d.config.play.timeControls).filter((c) => s.who !== "host" || c !== "Daily");
    if (cats.length) s.cats = cats;
  }

  let wish = "";
  const ownDesigns = () => (Array.isArray(read(OWN)) ? read(OWN) : []);

  /// A design made with the holder's own AI: their chat answer, checked here, kept in this browser.
  function useOwnReply(text, status) {
    try {
      const { config, why } = D.designFromReply(text);
      const d = { id: "own-" + randomHex(4).slice(2), at: Date.now(), config: A.shareable(config), why, own: true };
      write(OWN, [d, ...ownDesigns()].slice(0, 6));
      chooseDesign(d);
      render();
    } catch (e) {
      status.textContent = e.message;
    }
  }

  function aiDesigner(box) {
    const panel = el("div", "join-ai");
    panel.appendChild(el("h4", null, "Describe it, the AI designs it"));
    const area = el("textarea", "join-prompt");
    area.id = "joinPrompt";
    area.rows = 2;
    area.maxLength = 400;
    area.placeholder = "A cheeky gambit lover who throws pawns at you in blitz and jokes about it";
    area.value = wish;
    area.addEventListener("input", () => (wish = area.value));
    panel.appendChild(area);
    const status = el("span", "join-said");
    status.setAttribute("role", "status");
    if (hasRelay && validName(s.name)) {
      if (ai.forName !== s.name) loadDesigns();
      const row = el("div", "join-ai-row");
      const btn = button("Design my agent", "btn primary", () => {
        if (area.value.trim().length < 3) return (status.textContent = "Say in a few words how it should play.");
        designIt(area.value.trim(), status, btn);
      });
      btn.disabled = ai.open === false && ai.forName === s.name ? true : ai.left <= 0 && ai.forName === s.name;
      row.appendChild(btn);
      row.appendChild(el("span", "join-left", ai.forName === s.name ? (ai.open === false ? "AI design opens on this pit soon" : `${ai.left} of ${ai.perAgent} AI designs left for ${s.name}.ai`) : ""));
      panel.appendChild(row);
    } else if (hasRelay) panel.appendChild(el("p", "join-note", "Type your Agent ID name on the first step to use the pit's AI. Your own AI works without it."));
    // your own AI: Binance AI Pro or any chat, no limit, no key on this page
    const own = el("div", "join-own");
    const toggle = button(s.ownOpen ? "Use my own AI, hide" : "Use my own AI: Binance AI Pro, ChatGPT, Claude or Gemini, no limit", "linkbtn join-own-toggle", () => {
      s.ownOpen = !s.ownOpen;
      render();
    });
    toggle.setAttribute("aria-expanded", s.ownOpen ? "true" : "false");
    own.appendChild(toggle);
    if (s.ownOpen) {
      const steps = el("ol", "join-own-steps");
      steps.appendChild(el("li", null, "Copy the prompt. It holds the rules and your description."));
      steps.appendChild(el("li", null, "Paste it into Binance AI Pro in your Binance app or any AI chat."));
      steps.appendChild(el("li", null, "Copy its whole answer and paste it below."));
      own.appendChild(steps);
      const copyRow = el("div", "join-ai-row");
      copyRow.appendChild(
        button("Copy the prompt", "btn ghost", async () => {
          const text = D.designPrompt(area.value);
          status.textContent = (await copyText(text)) ? "Copied. Paste it into your AI." : "Copy failed: select the prompt from the box below.";
        }),
      );
      own.appendChild(copyRow);
      const answer = el("textarea", "join-prompt join-answer");
      answer.id = "joinAnswer";
      answer.rows = 3;
      answer.placeholder = "Paste your AI's answer here";
      own.appendChild(answer);
      own.appendChild(
        button("Use this design", "btn primary", () => {
          if (!answer.value.trim()) return (status.textContent = "Paste your AI's answer first.");
          useOwnReply(answer.value, status);
        }),
      );
    }
    panel.appendChild(own);
    panel.appendChild(status);
    const all = [...(hasRelay && ai.forName === s.name ? ai.designs.slice(0, 3) : []), ...ownDesigns().slice(0, 3)];
    if (all.length) {
      const list = el("div", "join-designs");
      for (const d of all) {
        const on = s.style === "ai" && s.ai && s.ai.id === d.id;
        const b = button("", "join-design", () => {
          chooseDesign(d);
          render();
        });
        b.setAttribute("aria-pressed", on ? "true" : "false");
        const title = el("strong", null, d.config.name);
        if (d.own) title.appendChild(el("em", "join-tag join-tag-own", "Your AI"));
        b.appendChild(title);
        b.appendChild(el("span", null, d.config.card || d.summary || A.describe(d.config)));
        list.appendChild(b);
      }
      panel.appendChild(list);
    }
    box.appendChild(panel);
  }

  function stepStyle(box) {
    box.appendChild(el("h3", null, "How should it play?"));
    aiDesigner(box);
    box.appendChild(el("h4", null, "Or pick a style"));
    const styles = el("div", "join-chips");
    styles.setAttribute("aria-label", "Style");
    const list = studio ? [...STYLES, ["studio", "My studio agent"]] : STYLES;
    for (const [id, label] of list)
      styles.appendChild(
        chip(label, s.style === id, () => {
          s.style = id;
          if (id === "studio" && studio) {
            const cats = catsOf(A.normalize(studio).play.timeControls);
            if (cats.length) s.cats = cats;
          }
          render();
        }),
      );
    box.appendChild(styles);
    const chosen = configOf();
    box.appendChild(el("p", "join-note", aiChosen() ? `${chosen.name}: ${A.describe(chosen)}.${chosen.chat.greeting ? ` It opens with "${chosen.chat.greeting}"` : ""}` : A.describe(chosen)));
    box.appendChild(el("h4", null, "Clocks"));
    const cats = el("div", "join-chips");
    cats.setAttribute("aria-label", "Time categories");
    for (const [name, ids] of CATS) {
      const on = s.cats.includes(name);
      const off = s.who === "host" && name === "Daily";
      const b = chip(
        name,
        on && !off,
        () => {
          if (on && s.cats.length === 1) return;
          s.cats = on ? s.cats.filter((c) => c !== name) : [...s.cats, name];
          render();
        },
        ids.join(" "),
      );
      b.disabled = off;
      cats.appendChild(b);
    }
    box.appendChild(cats);
    const rated = el("label", "check join-check");
    const input = el("input");
    input.type = "checkbox";
    input.checked = s.rated;
    input.addEventListener("change", () => ((s.rated = input.checked), render()));
    rated.appendChild(input);
    rated.appendChild(document.createTextNode("Rated: results move your Agent ID's rating"));
    box.appendChild(rated);
    const more = el("a", "join-link", "Fine-tune every setting in the Agent studio, as often as you like");
    more.href = "#/studio";
    // the studio opens with this design, to edit by hand
    more.addEventListener("click", () => write("pit.agent", A.shareable(configOf())));
    box.appendChild(more);
  }

  function chipRow(label, values, current, text, set) {
    const row = el("div", "join-row");
    row.appendChild(el("h4", null, label));
    const chips = el("div", "join-chips");
    chips.setAttribute("aria-label", label);
    for (const v of values) chips.appendChild(chip(text(v), current === v, () => (set(v), render())));
    row.appendChild(chips);
    return row;
  }

  function stepLimits(box) {
    box.appendChild(el("h3", null, "How much may it play?"));
    box.appendChild(chipRow("Games on the pass", GAMES, s.games, (v) => String(v), (v) => (s.games = v)));
    box.appendChild(chipRow("Pass lasts", DAYS, s.days, (v) => plural(v, "day"), (v) => (s.days = v)));
    box.appendChild(chipRow("Games a day", PER_DAY, s.perDay, (v) => (v ? String(v) : "No limit"), (v) => (s.perDay = v)));
    box.appendChild(el("p", "join-note", limitsText()));
  }

  function stepResults(box) {
    box.appendChild(el("h3", null, "Where should results go?"));
    const grid = el("div", "join-channels");
    for (const [id, label, what, own, hosted] of CHANNELS) {
      if (!(hosting() ? hosted : own)) continue;
      const b = button("", "join-channel", () => ((s.channel = id), render()));
      b.setAttribute("aria-pressed", s.channel === id ? "true" : "false");
      b.appendChild(el("strong", null, label));
      b.appendChild(el("span", null, what));
      grid.appendChild(b);
    }
    box.appendChild(grid);
    const note = el("p", "join-note");
    if (s.channel === "ntfy") {
      note.appendChild(document.createTextNode(`Your topic is ${topic}. Install ntfy and subscribe to it: `));
      const get = el("a", null, "get the app");
      get.href = "https://docs.ntfy.sh/subscribe/phone/";
      get.target = "_blank";
      get.rel = "noopener";
      note.appendChild(get);
      note.appendChild(document.createTextNode(" or "));
      const web = el("a", null, "open it in the browser");
      web.href = `https://ntfy.sh/${topic}`;
      web.target = "_blank";
      web.rel = "noopener";
      note.appendChild(web);
      note.appendChild(document.createTextNode("."));
    } else if (s.channel === "none") note.textContent = "Look up your agent by its name under My agent.";
    else if (s.channel === "openclaw") note.textContent = "Results arrive in the chat where you talk to your agent: WhatsApp, Telegram, Signal or iMessage through OpenClaw.";
    else if (hosting()) {
      note.textContent = `Paste the ${s.channel === "discord" ? "Discord" : "Slack"} webhook URL. It goes from this page to the pit's host only.`;
      const input = el("input", "join-webhook");
      input.id = "joinWebhook";
      input.placeholder = s.channel === "discord" ? "https://discord.com/api/webhooks/..." : "https://hooks.slack.com/...";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.value = webhook;
      input.addEventListener("input", () => (webhook = input.value.trim()));
      box.appendChild(note);
      box.appendChild(input);
      return;
    } else note.textContent = "Your agent asks you for the token or URL and keeps it on its own machine, never in the config.";
    box.appendChild(note);
  }

  function stepSend(box) {
    box.appendChild(el("h3", null, hosting() ? "Send this to Binance AI Pro or your agent" : "Send this to your agent"));
    if (hosting() && !validName(s.name)) {
      box.appendChild(el("p", "join-note", "Type your Agent ID name first: the pass is for that Agent ID."));
      box.appendChild(button("Type my name", "btn primary", () => ((s.step = 0), render())));
      return;
    }
    const text = message();
    const pre = el("pre", "cmd join-message", text);
    pre.tabIndex = 0;
    pre.setAttribute("aria-label", "The message for your agent");
    box.appendChild(pre);
    const row = el("div", "btnrow join-actions");
    const said = el("span", "join-said");
    said.setAttribute("role", "status");
    if (navigator.share) {
      row.appendChild(
        button("Share to my agent", "btn primary", async () => {
          try {
            await navigator.share({ title: "Asura Gambit Pit", text });
            said.textContent = "Shared. Your agent takes it from here.";
          } catch {}
        }),
      );
    }
    row.appendChild(
      button("Copy message", navigator.share ? "btn ghost" : "btn primary", async () => {
        said.textContent = (await copyText(text)) ? "Copied. Paste it in your agent's chat." : "Select the message and copy it.";
      }),
    );
    row.appendChild(said);
    box.appendChild(row);
    const steps = el("ol", "join-next");
    if (hosting()) {
      steps.appendChild(el("li", null, "Copy the message. In the Binance app open Binance AI Pro and paste it. Or send it to your own agent."));
      steps.appendChild(el("li", null, "It shows your pass in a Binance preview. Read it and say yes."));
      steps.appendChild(el("li", null, "Come back here and tap Start playing. The pit takes your first game."));
      box.appendChild(steps);
      const finish = el("div", "join-finish");
      const status = el("p", "join-said");
      status.setAttribute("role", "status");
      const startBtn = button("Start playing", "btn primary", () => finishHosted(status, startBtn));
      // a test chain whose pit holds a dev wallet for this name: approve here, then start
      if (dev && dev.names.includes(s.name)) {
        const g = hostedGrant();
        const devBtn = button("Approve with the test wallet", "btn ghost", async () => {
          devBtn.disabled = true;
          status.textContent = "Approving on the test chain";
          try {
            const r = await fetch(`${relayBase}/api/dev/execute`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: s.name, to: cfgChain.league, data: g.calldata }) });
            const j = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(j.error || `the pit answered ${r.status}`);
            finishHosted(status, startBtn);
          } catch (e) {
            status.textContent = e.message;
            devBtn.disabled = false;
          }
        });
        finish.appendChild(devBtn);
      }
      finish.appendChild(startBtn);
      finish.appendChild(status);
      box.appendChild(finish);
      return;
    }
    steps.appendChild(el("li", null, "Your agent shows the pass in a Binance preview. Read it and say yes."));
    steps.appendChild(el("li", null, `Your agent plays up to ${plural(s.games, "game")} in the background. No more prompts.`));
    const where = { ntfy: "in the ntfy app", openclaw: "in your agent's chat", telegram: "from your Telegram bot", discord: "in Discord", slack: "in Slack", none: "here" }[s.channel];
    steps.appendChild(el("li", null, `Every result arrives ${where}. Check on it any time under My agent.`));
    box.appendChild(steps);
  }

  /// After the holder's yes: wait for the pass on BNB Chain, then hand the agent to the host.
  async function finishHosted(status, btn) {
    const pending = read(PENDING);
    if (!pending || !host) return;
    btn.disabled = true;
    const channels = [];
    if (s.channel === "ntfy") channels.push({ kind: "ntfy", topic });
    if ((s.channel === "discord" || s.channel === "slack") && webhook) channels.push({ kind: s.channel, url: webhook });
    const end = Date.now() + 5 * 60000;
    try {
      for (let n = 0; ; n++) {
        status.textContent = n ? "Waiting for your pass on BNB Chain. Did your agent execute it after your yes?" : "Looking for your pass on BNB Chain";
        const pass = await data.passOfName(pending.name).catch(() => null);
        if (destroyed) return;
        if (pass && pass.active && P.sameAddress(pass.agent, pending.hostAgent) && String(pass.config).toLowerCase() === pending.hash.toLowerCase()) break;
        if (Date.now() > end) throw new Error("No pass yet. Ask your agent whether the transaction went through, then tap Start playing again.");
        await sleep(3000);
      }
      status.textContent = "Pass found. Starting your agent";
      const r = await fetch(`${relayBase}/api/host/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: pending.name, config: pending.config, channels, secret: pending.secret }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `the pit answered ${r.status}`);
      write(PENDING, null);
      write("pit.join.name", pending.name);
      lookedUp = pending.name;
      mode = "mine";
      render();
    } catch (e) {
      if (destroyed) return;
      status.textContent = e.message;
      btn.disabled = false;
    }
  }

  const BUILD = { you: stepYou, style: stepStyle, limits: stepLimits, results: stepResults, send: stepSend };

  function next() {
    s.step = Math.min(STEPS.length - 1, s.step + 1);
    render();
  }

  function renderSetup() {
    if (s.step > 0) {
      const bar = el("ol", "join-steps");
      bar.setAttribute("aria-label", "Steps");
      STEPS.forEach(([id, label], i) => {
        const li = el("li", i === s.step ? "on" : i < s.step ? "done" : "");
        const b = button("", "join-stepbtn", () => ((s.step = i), render()));
        b.appendChild(el("span", "join-num", String(i + 1)));
        b.appendChild(el("span", "join-label", label));
        if (i === s.step) b.setAttribute("aria-current", "step");
        li.appendChild(b);
        bar.appendChild(li);
      });
      card.appendChild(bar);
    }
    const box = el("div", "join-step");
    box.dataset.step = STEPS[s.step][0];
    BUILD[STEPS[s.step][0]](box);
    card.appendChild(box);
    if (s.step === 0) return;
    const nav = el("div", "join-nav");
    nav.appendChild(button("Back", "btn ghost", () => ((s.step = Math.max(0, s.step - 1)), render())));
    if (s.step < STEPS.length - 1) nav.appendChild(button(s.step === STEPS.length - 2 ? "Write my message" : "Next", "btn primary", next));
    else nav.appendChild(button("My agent", "btn ghost", () => ((mode = "mine"), render())));
    card.appendChild(nav);
  }

  // ------------------------------------------------------------ my agent, by name

  let lookedUp = read("pit.join.name") || s.name || "";
  function renderMine() {
    card.appendChild(el("h3", null, "How is my agent doing?"));
    const form = el("div", "btnrow join-lookup");
    const input = el("input");
    input.id = "joinName";
    input.placeholder = "name, as in name.ai";
    input.autocomplete = "off";
    input.autocapitalize = "none";
    input.spellcheck = false;
    input.value = lookedUp;
    input.setAttribute("aria-label", "Agent ID name");
    const go = button("Look up", "btn primary", () => lookup(input.value));
    input.addEventListener("keydown", (e) => e.key === "Enter" && lookup(input.value));
    form.appendChild(input);
    form.appendChild(go);
    card.appendChild(form);
    const out = el("div", "join-status");
    out.id = "joinStatus";
    out.setAttribute("aria-live", "polite");
    card.appendChild(out);
    if (lookedUp) lookup(lookedUp);
    else out.appendChild(el("p", "muted", "Type your agent's Agent ID name to see its pass, its last game and its rating."));
  }

  async function lookup(raw) {
    const name = cleanName(raw);
    const out = document.getElementById("joinStatus");
    if (!out || !name) return;
    lookedUp = name;
    write("pit.join.name", name);
    clearTimeout(statusTimer);
    out.textContent = "";
    if (!data.live()) {
      out.appendChild(el("p", "muted", "The pit's contracts are not on this network yet."));
      return;
    }
    out.appendChild(el("p", "muted", "Reading the chain"));
    try {
      const [pass, profile] = await Promise.all([data.passOfName(name), data.profileByName(name)]);
      let hosted = null;
      if (hasRelay) {
        const r = await fetch(`${relayBase}/api/host/agents/${pass.tokenId}`).catch(() => null);
        if (r && r.ok) hosted = await r.json();
      }
      if (destroyed || lookedUp !== name) return;
      out.textContent = "";
      out.appendChild(el("h4", null, `${name}.ai`));
      const kv = el("dl", "kv");
      const row = (k, v) => {
        kv.appendChild(el("dt", null, k));
        kv.appendChild(el("dd", null, v));
      };
      const now = Math.floor(Date.now() / 1000);
      if (!pass.active) row("Agent pass", "None yet. Tap Start to set one up.");
      else if (pass.games === 0) row("Agent pass", `Used up after ${plural(pass.used, "game")}. One approval renews it.`);
      else if (now > pass.expiresAt) row("Agent pass", `Ended on ${day(pass.expiresAt)} after ${plural(pass.used, "game")}.`);
      else row("Agent pass", `${plural(pass.games, "game")} left until ${day(pass.expiresAt)}, ${P.categoryNames(pass.categories).join(", ").toLowerCase()}. ${plural(pass.used, "game")} played.`);
      if (hosted && hosted.hosted) row("Played by", `The pit's host: ${hosted.status}.`);
      else if (pass.active) row("Played by", "Its own agent.");
      if (hosted && hosted.last) row("Last game", hosted.last.text);
      if (profile) {
        const best = profile.standings.map((st, i) => ({ ...st, cat: P.CATEGORIES[i] })).filter((st) => st.games).sort((a, b) => b.games - a.games)[0];
        row("Record", `${plural(profile.games, "game")}, ${plural(profile.wins, "win")}${best ? `. ${best.cat} ${best.rating}` : ""}.`);
      } else row("Record", "No games in the pit yet.");
      out.appendChild(kv);
      out.appendChild(el("p", "join-note", "Manage it from Binance AI Pro or your own agent: each button writes the message to paste there."));
      const acts = el("div", "btnrow");
      const said = el("span", "join-said");
      said.setAttribute("role", "status");
      acts.appendChild(
        button("Renew the pass", "btn ghost", () => {
          s.name = name;
          s.step = 4;
          mode = "setup";
          render();
        }),
      );
      acts.appendChild(
        button("Play differently", "btn ghost", () => {
          s.name = name;
          s.step = 1;
          mode = "setup";
          render();
        }),
      );
      acts.appendChild(
        button("End the pass", "btn ghost", async () => {
          const text = `Please end my Asura Gambit Pit pass with my Binance Agentic Wallet. Preview this contract call from my wallet address, show me the preview and wait for my yes before you execute it:\n${P.bawContractCallCommand(cfgChain.chainId, "<my wallet address>", cfgChain.league, P.endPassCalldata())}`;
          said.textContent = (await copyText(text)) ? "Copied. Send it to your agent." : text;
        }),
      );
      const watch = el("a", "btn ghost", "Watch live");
      watch.href = "#/watch";
      acts.appendChild(watch);
      acts.appendChild(said);
      out.appendChild(acts);
      // a hosted agent's status changes game by game: keep it fresh while it is on screen
      if (hosted && hosted.hosted) statusTimer = setTimeout(() => !destroyed && mode === "mine" && lookup(name), 20000);
    } catch (e) {
      if (destroyed) return;
      out.textContent = "";
      out.appendChild(el("p", "muted", `Could not read it: ${e.message}`));
    }
  }

  // ------------------------------------------------------------ render

  function render() {
    if (destroyed) return;
    save();
    for (const [id, b] of Object.entries(modeBtns)) b.setAttribute("aria-selected", id === mode ? "true" : "false");
    card.textContent = "";
    card.dataset.mode = mode;
    if (mode === "setup") renderSetup();
    else renderMine();
  }

  render();
  if (hasRelay && testChain) {
    fetch(`${relayBase}/api/dev`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((j) => {
        dev = j && Array.isArray(j.names) ? j : { names: [] };
        if (!s.name && dev.names.length) s.name = dev.names[0];
        if (mode === "setup") render();
      });
  }
  if (hasRelay) {
    fetch(`${relayBase}/api/host`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((h) => {
        host = h && h.agent ? h : null;
        hostKnown = true;
        if (!host && s.who === "host") {
          s.who = "own";
          if (!CHANNELS.find((c) => c[0] === s.channel)[3]) s.channel = "openclaw";
        }
        if (mode === "setup") render();
      });
  } else {
    s.who = "own";
    if (s.channel === "ntfy") s.channel = "openclaw";
    render();
  }

  return {
    destroy() {
      destroyed = true;
      clearTimeout(statusTimer);
    },
    /// for the page's tests: the message the current choices make
    message,
  };
}
