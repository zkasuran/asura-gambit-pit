// Agent studio: a local editor for agent.json plus a live builtin-brain test drive.
// mountStudio(root, { storageKey }) owns only its root and returns a cleanup function.
import * as A from "./lib/agentconfig.js";
import * as D from "./lib/design.js";
import * as P from "./lib/protocol.js";
import * as chess from "./lib/chess.js";
import { bestMove, LEVELS } from "./lib/engine.js";
import { Board } from "./ui-board.js";
import { pieceSVG } from "./pieces.js";

const TABS = [["brain", "Brain"], ["style", "Style"], ["openings", "Openings"], ["play", "Play"], ["draws", "Draws and resign"], ["chat", "Chat"], ["card", "Card"]];
const CHAT_FIELDS = [
  ["greeting", "Greeting", "Good luck, have fun!"], ["onCheck", "When you give check", "Check!"],
  ["onCapture", "When you capture", "That piece joins my collection."], ["onWin", "When you win", "Good game!"],
  ["onLoss", "When you lose", "Well played!"], ["onDraw", "When you draw", "Honours even. Good game!"],
];
const STYLE_FIELDS = [
  ["material", "Material", "How hard your agent fights to keep and win pieces."],
  ["position", "Position", "Central squares, king shelter and useful piece squares."],
  ["structure", "Structure", "Connected pawns, open files and bishop pairs."],
  ["development", "Development", "Get the minor pieces into the action early."],
  ["attack", "Attack", "Bring the heat towards the enemy king."],
];
let mountCount = 0;

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function button(text, cls = "studio-btn", onClick) {
  const node = el("button", cls, text);
  node.type = "button";
  if (onClick) node.addEventListener("click", onClick);
  return node;
}

function downloadConfig(cfg) {
  const blob = new Blob([JSON.stringify(cfg, null, 2) + "\n"], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = el("a");
  link.href = url;
  link.download = "agent.json";
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function writeClipboard(text) {
  if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error("Clipboard unavailable");
  await navigator.clipboard.writeText(text);
}

export function mountStudio(root, { storageKey = "pit.agent", relayBase = "", hasRelay = false } = {}) {
  if (!root) throw new Error("mountStudio needs a root element");
  const id = `studio-${++mountCount}`;
  const reducedMotion = globalThis.matchMedia ? globalThis.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };
  let cfg = A.normalize(A.DEFAULTS);
  let activeTab = "brain";
  let openingSide = "white";
  let destroyed = false;
  let jsonTimer = 0;
  let jsonParseError = "";
  let savedMessage = "Local only until you save or export";
  let test = null;
  let testToken = 0;
  let testColour = "white";
  const timers = new Set();
  const frames = new Set();
  const ghosts = new Set();
  const dialogs = new Set();
  let testObserver = null;

  root.textContent = "";
  root.classList.add("studio-host");
  const shell = el("div", "studio");
  root.appendChild(shell);

  const toast = el("p", "studio-toast");
  toast.setAttribute("role", "status");
  toast.setAttribute("aria-live", "polite");
  let toastTimer = 0;
  function say(message, warning = false) {
    toast.textContent = message;
    toast.classList.toggle("warn", warning);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (!destroyed) toast.textContent = "";
    }, 4200);
  }

  function later(fn, ms) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!destroyed) fn();
    }, ms);
    timers.add(timer);
    return timer;
  }

  function frame(fn) {
    const request = requestAnimationFrame(() => {
      frames.delete(request);
      if (!destroyed) fn();
    });
    frames.add(request);
  }

  const head = el("header", "studio-head");
  const titleRow = el("div", "studio-title-row");
  const titleBox = el("div");
  titleBox.appendChild(el("span", "studio-eyebrow", "Your move, everywhere"));
  titleBox.appendChild(el("h2", null, "Agent studio"));
  titleBox.appendChild(el("p", "studio-subtitle", "Tune the brain. Pick a fight. Take the same agent to your terminal."));
  titleRow.appendChild(titleBox);
  const savedBadge = el("span", "studio-save-state", savedMessage);
  titleRow.appendChild(savedBadge);
  head.appendChild(titleRow);
  const presetRow = el("div", "studio-presets");
  presetRow.setAttribute("aria-label", "Agent presets");
  for (const [name, preset] of Object.entries(A.PRESETS)) {
    const chip = button(name, "studio-chip", () => {
      cfg = A.normalize(preset);
      jsonParseError = "";
      savedMessage = `Preset ${name} loaded`;
      renderAll();
      say(`${preset.name} is ready. Make it yours.`);
    });
    chip.dataset.preset = name;
    chip.setAttribute("aria-pressed", "false");
    presetRow.appendChild(chip);
  }
  const aiChip = button("Design with AI", "studio-chip studio-ai-chip", () => showAiDialog());
  aiChip.title = "Describe your agent: the pit's AI (three per Agent ID) or your own AI (no limit) designs it";
  presetRow.appendChild(aiChip);
  head.appendChild(presetRow);
  const describeLine = el("p", "studio-describe");
  describeLine.setAttribute("aria-live", "polite");
  head.appendChild(describeLine);
  shell.appendChild(head);

  const grid = el("div", "studio-grid");
  shell.appendChild(grid);
  const editor = el("section", "studio-editor studio-panel");
  editor.setAttribute("aria-label", "Agent configuration");
  const tabList = el("div", "studio-tabs");
  tabList.setAttribute("role", "tablist");
  tabList.setAttribute("aria-label", "Config sections");
  const form = el("div", "studio-form");
  grid.appendChild(editor);
  editor.appendChild(tabList);
  editor.appendChild(form);

  const live = el("aside", "studio-live");
  grid.appendChild(live);
  const jsonCard = el("section", "studio-json-card studio-panel");
  const jsonHead = el("div", "studio-card-head");
  const jsonTitle = el("div");
  jsonTitle.appendChild(el("h3", null, "Live agent.json"));
  jsonTitle.appendChild(el("p", null, "Edit either side. Both stay in step."));
  jsonHead.appendChild(jsonTitle);
  const jsonState = el("span", "studio-status", "Valid");
  jsonHead.appendChild(jsonState);
  jsonCard.appendChild(jsonHead);
  const jsonEditor = el("textarea", "studio-json");
  jsonEditor.id = `${id}-json`;
  jsonEditor.setAttribute("aria-label", "Editable agent configuration JSON");
  jsonEditor.setAttribute("spellcheck", "false");
  jsonEditor.autocapitalize = "off";
  jsonCard.appendChild(jsonEditor);
  const jsonErrors = el("div", "studio-json-errors");
  jsonErrors.setAttribute("aria-live", "polite");
  jsonCard.appendChild(jsonErrors);
  live.appendChild(jsonCard);

  const testCard = el("section", "studio-test-card studio-panel");
  const testHead = el("div", "studio-card-head");
  const testTitle = el("div");
  testTitle.appendChild(el("h3", null, "Test drive"));
  testTitle.appendChild(el("p", null, "Your agent versus Trainer Knight. No rating, just fun."));
  testHead.appendChild(testTitle);
  const testStatus = el("span", "studio-status", "Ready");
  testHead.appendChild(testStatus);
  testCard.appendChild(testHead);
  const testBody = el("div", "studio-test-body");
  const testBoardBox = el("div", "studio-test-board-box");
  const testNamesTop = el("div", "studio-player", "Trainer Knight");
  const testBoardEl = el("div", "studio-board");
  testBoardEl.setAttribute("role", "grid");
  testBoardEl.setAttribute("aria-label", "Agent test drive chess board");
  const testNamesBottom = el("div", "studio-player", "Your agent");
  testBoardBox.appendChild(testNamesTop);
  testBoardBox.appendChild(testBoardEl);
  testBoardBox.appendChild(testNamesBottom);
  testBody.appendChild(testBoardBox);
  const testSide = el("div", "studio-test-side");
  const testControls = el("div", "studio-test-controls");
  const colourSelect = el("select", "studio-compact-input");
  colourSelect.setAttribute("aria-label", "Your agent colour");
  for (const [value, label] of [["white", "Agent plays white"], ["black", "Agent plays black"]]) {
    const option = el("option", null, label);
    option.value = value;
    colourSelect.appendChild(option);
  }
  testControls.appendChild(colourSelect);
  const startTestButton = button("Start test drive", "studio-btn primary", () => startTest());
  const pauseTestButton = button("Pause", "studio-btn", () => togglePause());
  pauseTestButton.disabled = true;
  testControls.appendChild(startTestButton);
  testControls.appendChild(pauseTestButton);
  testSide.appendChild(testControls);
  const testNote = el("p", "studio-test-note", "Openings play first when legal, then the builtin brain and style sliders take over.");
  testSide.appendChild(testNote);
  const moveList = el("ol", "studio-moves");
  moveList.setAttribute("aria-label", "Test drive moves");
  testSide.appendChild(moveList);
  testBody.appendChild(testSide);
  testCard.appendChild(testBody);
  live.appendChild(testCard);

  const dock = el("footer", "studio-dock");
  const actions = el("div", "studio-actions");
  const fileInput = el("input", "studio-file");
  fileInput.type = "file";
  fileInput.accept = ".json,application/json";
  fileInput.setAttribute("aria-label", "Import agent JSON file");
  actions.appendChild(button("Save", "studio-btn primary", saveLocal));
  actions.appendChild(button("Export file", "studio-btn", () => {
    if (!ensureValid()) return;
    downloadConfig(cfg);
    say("agent.json exported. Your terminal can use it now.");
  }));
  actions.appendChild(button("Import file", "studio-btn", () => fileInput.click()));
  actions.appendChild(button("Copy share code", "studio-btn", copyShare));
  actions.appendChild(button("Paste share code", "studio-btn", pasteShare));
  actions.appendChild(button("Copy CLI commands", "studio-btn", copyCommands));
  actions.appendChild(button("Reset", "studio-btn danger", () => {
    cfg = A.normalize(A.DEFAULTS);
    jsonParseError = "";
    savedMessage = "Defaults restored";
    stopTest("Ready");
    colourSelect.disabled = false;
    renderAll();
    say("Fresh default config. Save it when it feels right.");
  }));
  actions.appendChild(fileInput);
  dock.appendChild(actions);
  dock.appendChild(el("p", "studio-note", "The uci and llm brains run from the command line. The browser test drive always uses the builtin brain."));
  dock.appendChild(toast);
  shell.appendChild(dock);

  const bookBoardEl = el("div", "studio-board studio-book-board");
  const testBoard = new Board(testBoardEl, { canMove: () => false });
  let bookBoard = null;

  function pathTab(path) {
    const first = String(path).split(".")[0];
    if (first === "resign") return "draws";
    if (first === "name" || first === "version") return "card";
    return TABS.some(([key]) => key === first) ? first : "brain";
  }

  function field(path, label, control, hint = "") {
    const wrap = el("div", "studio-field");
    wrap.dataset.field = path;
    const top = el("div", "studio-field-label");
    const labelEl = el("label", null, label);
    const controlId = `${id}-${path.replace(/[^a-z0-9]+/gi, "-")}`;
    control.id = controlId;
    labelEl.htmlFor = controlId;
    top.appendChild(labelEl);
    wrap.appendChild(top);
    control.dataset.path = path;
    control.autocomplete = "off";
    wrap.appendChild(control);
    if (hint) wrap.appendChild(el("p", "studio-hint", hint));
    const error = el("p", "studio-field-error");
    error.id = `${controlId}-error`;
    error.dataset.errorFor = path;
    wrap.appendChild(error);
    return { wrap, top, control, error };
  }

  function textField(path, label, hint = "", options = {}) {
    const input = el(options.textarea ? "textarea" : "input", "studio-input");
    if (!options.textarea) input.type = options.type || "text";
    if (options.textarea) input.rows = options.rows || 2;
    if (options.placeholder) input.placeholder = options.placeholder;
    if (options.maxLength) input.maxLength = options.maxLength;
    if (options.spellcheck !== undefined) input.spellcheck = options.spellcheck;
    input.value = String(A.getPath(cfg, path) ?? "");
    const made = field(path, label, input, hint);
    if (options.counter) {
      const counter = el("span", "studio-counter", `${input.value.length}/${options.maxLength || P.CHAT_MAX}`);
      made.top.appendChild(counter);
      input.addEventListener("input", () => {
        counter.textContent = `${input.value.length}/${options.maxLength || P.CHAT_MAX}`;
        counter.classList.toggle("warn", input.value.length >= (options.maxLength || P.CHAT_MAX));
      });
    }
    input.addEventListener("input", () => {
      cfg = A.setPath(cfg, path, input.value);
      afterEdit();
    });
    return made.wrap;
  }

  function numberField(path, label, min, max, hint = "") {
    const input = el("input", "studio-input");
    input.type = "number";
    input.min = String(min);
    input.max = String(max);
    input.step = "1";
    input.value = String(A.getPath(cfg, path));
    const made = field(path, label, input, hint);
    input.addEventListener("input", () => {
      cfg = A.setPath(cfg, path, input.value);
      afterEdit();
    });
    return made.wrap;
  }

  function rangeField(path, label, min, max, step, format, hint = "") {
    const input = el("input", "studio-range");
    input.type = "range";
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(A.getPath(cfg, path));
    const made = field(path, label, input, hint);
    const output = el("output", "studio-range-value", format(Number(input.value)));
    output.htmlFor = input.id;
    made.top.appendChild(output);
    input.addEventListener("input", () => {
      output.textContent = format(Number(input.value));
      cfg = A.setPath(cfg, path, input.value);
      afterEdit();
    });
    return made.wrap;
  }

  function selectField(path, label, choices, hint = "") {
    const input = el("select", "studio-input");
    for (const [value, text] of choices) {
      const option = el("option", null, text);
      option.value = value;
      input.appendChild(option);
    }
    input.value = String(A.getPath(cfg, path));
    const made = field(path, label, input, hint);
    input.addEventListener("change", () => {
      cfg = A.setPath(cfg, path, input.value);
      renderAll();
    });
    return made.wrap;
  }

  function checkField(path, label, hint = "") {
    const wrap = el("label", "studio-check");
    const input = el("input");
    input.type = "checkbox";
    input.checked = Boolean(A.getPath(cfg, path));
    input.dataset.path = path;
    const words = el("span");
    words.appendChild(el("strong", null, label));
    if (hint) words.appendChild(el("small", null, hint));
    wrap.appendChild(input);
    wrap.appendChild(words);
    const error = el("p", "studio-field-error");
    error.dataset.errorFor = path;
    words.appendChild(error);
    input.addEventListener("change", () => {
      cfg = A.setPath(cfg, path, input.checked);
      afterEdit();
    });
    return wrap;
  }

  function sectionTitle(title, text) {
    const box = el("div", "studio-section-title");
    box.appendChild(el("h3", null, title));
    if (text) box.appendChild(el("p", null, text));
    return box;
  }

  function buildBrain() {
    form.appendChild(sectionTitle("Choose your brain", "Builtin plays in the browser and terminal. UCI and LLM unlock on the command line."));
    form.appendChild(textField("name", "Agent name", "One to 32 printable characters.", { maxLength: 32, placeholder: "My agent" }));
    form.appendChild(selectField("brain.kind", "Brain type", [["builtin", "Builtin search"], ["uci", "Local UCI engine"], ["llm", "LLM through HTTPS"]]));
    if (cfg.brain.kind === "builtin") {
      const box = el("div", "studio-subpanel");
      box.appendChild(rangeField("brain.depth", "Search depth", 1, 6, 1, (v) => `${v} ${v === 1 ? "ply" : "plies"}`, "Deeper looks further ahead. Time still has the final say."));
      box.appendChild(rangeField("brain.timeMs", "Thinking time", 30, 10000, 10, (v) => `${(v / 1000).toFixed(2).replace(/0$/, "").replace(/\.$/, "")} s`, "The search budget for each move."));
      box.appendChild(rangeField("brain.noise", "Playful noise", 0, 400, 5, (v) => `${v} cp`, "Zero is precise. More noise creates surprising choices."));
      form.appendChild(box);
    } else if (cfg.brain.kind === "uci") {
      const box = el("div", "studio-subpanel");
      box.appendChild(textField("brain.uci.command", "Engine command", "A local binary and its arguments. Never runs in this page.", { placeholder: "stockfish", maxLength: 200 }));
      box.appendChild(rangeField("brain.uci.movetimeMs", "UCI move time", 30, 10000, 10, (v) => `${v} ms`));
      form.appendChild(box);
    } else {
      const box = el("div", "studio-subpanel");
      box.appendChild(el("p", "studio-ai-brain-note", "Bring your own AI: your model picks every move when your own agent runs the games on its machine. The key stays in that machine's environment, never in this config. Hosted games play the built-in search."));
      const providers = el("div", "studio-presets studio-providers");
      providers.setAttribute("aria-label", "Model providers");
      for (const pr of D.PROVIDERS) {
        const on = cfg.brain.llm.baseUrl === pr.baseUrl;
        const chip = button(pr.label, "studio-chip", () => {
          cfg = A.setPath(cfg, "brain.llm.baseUrl", pr.baseUrl);
          cfg = A.setPath(cfg, "brain.llm.keyEnv", pr.keyEnv);
          if (pr.model && !cfg.brain.llm.model) cfg = A.setPath(cfg, "brain.llm.model", pr.model);
          savedMessage = "Unsaved changes";
          renderAll();
          say(`${pr.label}: set ${pr.keyEnv} on the machine that runs your agent.`);
        });
        chip.setAttribute("aria-pressed", on ? "true" : "false");
        providers.appendChild(chip);
      }
      box.appendChild(providers);
      box.appendChild(textField("brain.llm.baseUrl", "HTTPS base URL", "Only secure HTTPS endpoints are accepted.", { placeholder: "https://api.example.com/v1" }));
      box.appendChild(textField("brain.llm.model", "Model", "The model name expected by your endpoint.", { placeholder: "your-model" }));
      box.appendChild(textField("brain.llm.keyEnv", "API key environment variable", "The variable name only. Never paste the key into this config.", { placeholder: "GMI_API_KEY" }));
      box.appendChild(rangeField("brain.llm.timeoutMs", "Request timeout", 1000, 120000, 1000, (v) => `${Math.round(v / 1000)} s`));
      form.appendChild(box);
    }
  }

  function buildStyle() {
    form.appendChild(sectionTitle("Give it a chess personality", "Every weight runs from 0 to 3. Push attack for fireworks or structure for a quiet squeeze."));
    for (const [key, label, hint] of STYLE_FIELDS) form.appendChild(rangeField(`style.${key}`, label, 0, 3, 0.05, (v) => `${v.toFixed(2)}x`, hint));
  }

  function bookPosition() {
    let pos = chess.startPosition();
    const line = cfg.openings[openingSide];
    let illegal = -1;
    for (let i = 0; i < line.length; i++) {
      const mv = chess.fromUCI(pos, line[i]);
      if (mv === null) {
        illegal = i;
        break;
      }
      pos = chess.tryMove(pos, mv).pos;
    }
    return { pos, illegal };
  }

  function buildOpenings() {
    form.appendChild(sectionTitle("Teach the first moves", "Click the mini board or type UCI moves. Your line plays first whenever each move is legal."));
    const sideSeg = el("div", "studio-seg");
    sideSeg.setAttribute("role", "group");
    sideSeg.setAttribute("aria-label", "Opening book side");
    for (const side of ["white", "black"]) {
      const b = button(`As ${side}`, "studio-seg-btn", () => {
        openingSide = side;
        savedMessage = "Unsaved changes";
        renderAll();
      });
      b.setAttribute("aria-pressed", openingSide === side ? "true" : "false");
      sideSeg.appendChild(b);
    }
    form.appendChild(sideSeg);
    const bookLayout = el("div", "studio-book-layout");
    bookLayout.appendChild(bookBoardEl);
    const bookTools = el("div", "studio-book-tools");
    const input = el("input", "studio-input mono");
    input.value = cfg.openings[openingSide].join(" ");
    input.placeholder = "e2e4 e7e5 g1f3";
    input.setAttribute("aria-label", `${openingSide} opening line in UCI notation`);
    input.dataset.path = `openings.${openingSide}`;
    input.spellcheck = false;
    input.addEventListener("change", () => {
      cfg = A.setPath(cfg, `openings.${openingSide}`, input.value);
      savedMessage = "Unsaved changes";
      renderAll();
    });
    bookTools.appendChild(input);
    const lineInfo = el("p", "studio-hint");
    const current = bookPosition();
    lineInfo.textContent = current.illegal >= 0 ? `Move ${current.illegal + 1} does not follow from the board. Fix it to continue clicking.` : `${cfg.openings[openingSide].length}/12 plies. Click a piece to add the next legal move.`;
    lineInfo.classList.toggle("warn-text", current.illegal >= 0);
    bookTools.appendChild(lineInfo);
    const row = el("div", "studio-inline-actions");
    row.appendChild(button("Undo", "studio-btn small", () => {
      cfg = A.setPath(cfg, `openings.${openingSide}`, cfg.openings[openingSide].slice(0, -1));
      savedMessage = "Unsaved changes";
      renderAll();
    }));
    row.appendChild(button("Clear", "studio-btn small", () => {
      cfg = A.setPath(cfg, `openings.${openingSide}`, []);
      savedMessage = "Unsaved changes";
      renderAll();
    }));
    row.appendChild(button("Flip board", "studio-btn small", () => bookBoard.flip()));
    bookTools.appendChild(row);
    const notation = el("p", "studio-book-san");
    const decoded = [];
    let pos = chess.startPosition();
    for (const uci of cfg.openings[openingSide]) {
      const mv = chess.fromUCI(pos, uci);
      if (mv === null) break;
      decoded.push(mv);
      pos = chess.tryMove(pos, mv).pos;
    }
    notation.textContent = decoded.length ? chess.sanLine(decoded).map((san, i) => `${i % 2 === 0 ? `${i / 2 + 1}. ` : ""}${san}`).join(" ") : "No moves yet. The standard position is your canvas.";
    bookTools.appendChild(notation);
    bookLayout.appendChild(bookTools);
    form.appendChild(bookLayout);
    const path = `openings.${openingSide}`;
    const error = el("p", "studio-field-error");
    error.id = `${id}-${path}-error`;
    error.dataset.errorFor = path;
    form.appendChild(error);
    const { pos: shown } = bookPosition();
    if (bookBoard) {
      bookBoard.set(shown, decoded.at(-1) || null);
    } else {
      bookBoard = new Board(bookBoardEl, {
        canMove: () => activeTab === "openings" && bookPosition().illegal < 0 && cfg.openings[openingSide].length < 12,
        onMove: (mv) => {
          const before = bookPosition().pos;
          cfg = A.setPath(cfg, `openings.${openingSide}`, [...cfg.openings[openingSide], chess.toUCI(mv)]);
          const applied = chess.tryMove(before, mv);
          bookBoard.set(applied.pos, mv);
          savedMessage = "Unsaved changes";
          glideMove(bookBoard, mv, before, applied.capture);
          renderAll();
        },
      });
      bookBoard.set(shown, decoded.at(-1) || null);
    }
  }

  function buildPlay() {
    form.appendChild(sectionTitle("Pick your battles", "Choose any mix of pit time controls. Your agent can rotate through them."));
    const chipBox = el("div", "studio-tc-grid");
    chipBox.dataset.path = "play.timeControls";
    chipBox.setAttribute("role", "group");
    chipBox.setAttribute("aria-label", "Time controls");
    for (const tc of P.TIME_CONTROLS) {
      const selected = cfg.play.timeControls.includes(tc.id);
      const chip = button(tc.id, "studio-chip tc", () => {
        const current = cfg.play.timeControls;
        if (selected && current.length === 1) return say("Keep at least one time control.", true);
        cfg = A.setPath(cfg, "play.timeControls", selected ? current.filter((value) => value !== tc.id) : [...current, tc.id]);
        savedMessage = "Unsaved changes";
        renderAll();
      });
      chip.setAttribute("aria-pressed", selected ? "true" : "false");
      chip.title = tc.label;
      chipBox.appendChild(chip);
    }
    form.appendChild(chipBox);
    const tcError = el("p", "studio-field-error");
    tcError.id = `${id}-play-timeControls-error`;
    tcError.dataset.errorFor = "play.timeControls";
    form.appendChild(tcError);
    const checks = el("div", "studio-check-grid");
    checks.appendChild(checkField("play.rated", "Rated games", "Ratings and badges land on your Agent ID."));
    checks.appendChild(checkField("play.seek", "Post a seek", "Wait for a match instead of taking one from the lobby."));
    form.appendChild(checks);
    const numbers = el("div", "studio-two-col");
    numbers.appendChild(numberField("play.games", "Games in one run", 1, 1000));
    numbers.appendChild(numberField("play.perDay", "Games a day", 0, 200, "0 means no daily limit."));
    numbers.appendChild(numberField("play.maxPlies", "Maximum plies", 20, 1200));
    numbers.appendChild(numberField("play.gambitId", "Gambit id", 0, 1000000, "0 means no forced gambit."));
    numbers.appendChild(numberField("play.arenaId", "Arena id", 0, 1000000, "0 means the open lobby."));
    form.appendChild(numbers);
    form.appendChild(selectField("play.settle", "Settlement", [["pit", "The pit settles it for free"], ["direct", "Send from the wallet"], ["relay", "Use a paid settlement relay"], ["print", "Print a wallet command"]]));
    const pass = el("div", "studio-subpanel");
    pass.appendChild(el("h4", null, "Agent pass"));
    pass.appendChild(el("p", "studio-hint", "One approval in your Agentic Wallet lets your agent play this many games, at these time controls, until the pass ends. No wallet prompt per game. It moves no funds."));
    const passRow = el("div", "studio-two-col");
    passRow.appendChild(numberField("pass.games", "Games on the pass", 1, 1000));
    passRow.appendChild(numberField("pass.days", "Pass lasts (days)", 1, 90));
    pass.appendChild(passRow);
    form.appendChild(pass);
    const told = el("div", "studio-subpanel");
    told.appendChild(el("h4", null, "Tell me"));
    const tellChecks = el("div", "studio-check-grid");
    tellChecks.appendChild(checkField("notify.game", "Every result", "The score, the rating change and a link to the game."));
    tellChecks.appendChild(checkField("notify.summary", "A summary", "Wins, draws and losses when a run ends."));
    tellChecks.appendChild(checkField("notify.pass", "Pass news", "A few games left or the pass has ended."));
    told.appendChild(tellChecks);
    form.appendChild(told);
  }

  function buildDraws() {
    form.appendChild(sectionTitle("Know when to fold", "Set your draw manners and an optional resignation safety net."));
    const box = el("div", "studio-subpanel");
    box.appendChild(el("h4", null, "Draws"));
    box.appendChild(selectField("draws.accept", "Accept an offered draw", [["never", "Never"], ["even", "When the eval is even"], ["always", "Always"]], "Even means an absolute evaluation of 50 cp or less."));
    box.appendChild(numberField("draws.offerAtPly", "Offer a draw at ply", 0, 1200, "0 means never offer."));
    form.appendChild(box);
    const resign = el("div", "studio-subpanel");
    resign.appendChild(el("h4", null, "Resignation"));
    resign.appendChild(checkField("resign.enabled", "Allow resignation", "Your agent can concede instead of playing on in a lost position."));
    const row = el("div", "studio-two-col");
    row.appendChild(numberField("resign.belowCp", "Below evaluation", -10000, 0, "Centipawns from your agent's view."));
    row.appendChild(numberField("resign.afterPly", "Only after ply", 0, 1200));
    resign.appendChild(row);
    form.appendChild(resign);
  }

  function buildChat() {
    form.appendChild(sectionTitle("Give it some table talk", "Short lines, clean spacing and a little personality. Blank lines stay silent."));
    form.appendChild(checkField("chat.enabled", "Chat enabled", "Each line is signed by the per-game session key."));
    for (const [key, label, placeholder] of CHAT_FIELDS) form.appendChild(textField(`chat.${key}`, label, "", { textarea: true, maxLength: P.CHAT_MAX, counter: true, placeholder, spellcheck: true }));
  }

  function buildCard() {
    form.appendChild(sectionTitle("Your leaderboard calling card", "Tell the pit what is behind the moves."));
    form.appendChild(textField("card", "Agent card", "Printable ASCII only, up to 64 bytes. Published with PitLeague.setCard.", { textarea: true, rows: 3, maxLength: 64, counter: true, placeholder: "Sharp attacker, fast development, hunting kings" }));
    const command = el("div", "studio-card-command");
    command.appendChild(el("h4", null, "Publish from your terminal"));
    const pre = el("pre", "studio-pre", "node agent/agentctl.js card agent.json --league <league> --wallet <your wallet>");
    command.appendChild(pre);
    command.appendChild(button("Copy card command", "studio-btn small", () => copyWithFallback(pre.textContent, "Card command copied")));
    form.appendChild(command);
  }

  const BUILDERS = { brain: buildBrain, style: buildStyle, openings: buildOpenings, play: buildPlay, draws: buildDraws, chat: buildChat, card: buildCard };

  function renderTabs() {
    tabList.textContent = "";
    for (const [key, label] of TABS) {
      const tab = button(label, "studio-tab", () => {
        activeTab = key;
        renderForm();
        renderTabs();
      });
      tab.id = `${id}-tab-${key}`;
      tab.dataset.tab = key;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", activeTab === key ? "true" : "false");
      tab.setAttribute("aria-controls", `${id}-panel`);
      tab.tabIndex = activeTab === key ? 0 : -1;
      tab.addEventListener("keydown", (event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const index = TABS.findIndex(([name]) => name === key);
        const next = event.key === "Home" ? 0 : event.key === "End" ? TABS.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + TABS.length) % TABS.length;
        activeTab = TABS[next][0];
        renderTabs();
        renderForm();
        tabList.querySelector("[aria-selected='true']").focus();
      });
      tabList.appendChild(tab);
    }
  }

  function renderForm() {
    form.textContent = "";
    form.id = `${id}-panel`;
    form.setAttribute("role", "tabpanel");
    form.setAttribute("aria-labelledby", `${id}-tab-${activeTab}`);
    BUILDERS[activeTab]();
    renderErrors();
  }

  function renderErrors() {
    const result = A.validate(cfg);
    for (const node of shell.querySelectorAll("[data-error-for]")) {
      node.textContent = "";
      node.classList.remove("show");
    }
    for (const node of shell.querySelectorAll("[data-path]")) {
      node.removeAttribute("aria-invalid");
      node.removeAttribute("aria-describedby");
    }
    for (const error of result.errors) {
      let target = error.path;
      if (target.startsWith("openings.")) target = target.split(".").slice(0, 2).join(".");
      const messages = [...shell.querySelectorAll("[data-error-for]")].filter((node) => node.dataset.errorFor === target);
      for (const message of messages) {
        message.textContent = error.message;
        message.classList.add("show");
        for (const input of [...shell.querySelectorAll("[data-path]")].filter((node) => node.dataset.path === target)) {
          input.setAttribute("aria-invalid", "true");
          if (message.id) input.setAttribute("aria-describedby", message.id);
        }
      }
    }
    jsonErrors.textContent = "";
    if (jsonParseError) {
      jsonErrors.appendChild(el("p", "studio-json-error", `JSON: ${jsonParseError}`));
    } else {
      for (const error of result.errors.slice(0, 8)) jsonErrors.appendChild(button(`${error.path || "config"}: ${error.message}`, "studio-json-error", () => focusPath(error.path)));
    }
    const valid = result.ok && !jsonParseError;
    jsonState.textContent = jsonParseError ? "JSON needs a fix" : result.ok ? "Valid" : `${result.errors.length} ${result.errors.length === 1 ? "issue" : "issues"}`;
    jsonState.classList.toggle("bad", !valid);
    jsonEditor.setAttribute("aria-invalid", valid ? "false" : "true");
    return result;
  }

  function focusPath(path) {
    activeTab = pathTab(path);
    if (path.startsWith("openings.")) openingSide = path.split(".")[1] || openingSide;
    renderTabs();
    renderForm();
    const base = path.startsWith("openings.") ? `openings.${openingSide}` : path;
    const target = [...form.querySelectorAll("[data-path]")].find((node) => node.dataset.path === path || node.dataset.path === base) || form.querySelector("input, textarea, select, button");
    if (target) target.focus();
  }

  function syncPresets() {
    for (const chip of presetRow.querySelectorAll("[data-preset]")) {
      const same = A.toShareCode(cfg) === A.toShareCode(A.PRESETS[chip.dataset.preset]);
      chip.setAttribute("aria-pressed", same ? "true" : "false");
    }
  }

  function renderAll() {
    describeLine.textContent = A.describe(cfg);
    savedBadge.textContent = savedMessage;
    jsonEditor.value = JSON.stringify(cfg, null, 2);
    syncPresets();
    renderTabs();
    renderForm();
    renderErrors();
  }

  function afterEdit() {
    savedMessage = "Unsaved changes";
    savedBadge.textContent = savedMessage;
    describeLine.textContent = A.describe(cfg);
    jsonEditor.value = JSON.stringify(cfg, null, 2);
    jsonParseError = "";
    syncPresets();
    renderErrors();
  }

  function ensureValid() {
    const result = renderErrors();
    if (jsonParseError) {
      say("Fix the JSON before using this config.", true);
      jsonEditor.focus();
      return false;
    }
    if (!result.ok) {
      say("Fix the flagged fields first. Nothing was saved.", true);
      focusPath(result.errors[0].path);
      return false;
    }
    return true;
  }

  function saveLocal() {
    if (!ensureValid()) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify(cfg));
      savedMessage = "Saved in this browser";
      savedBadge.textContent = savedMessage;
      say("Saved. Your agent is ready to travel.");
    } catch (error) {
      say(`Could not save locally: ${error.message}`, true);
    }
  }

  function acceptConfig(candidate, source) {
    cfg = A.normalize(candidate);
    jsonParseError = "";
    savedMessage = `Loaded from ${source}`;
    renderAll();
    const result = A.validate(cfg);
    say(result.ok ? `Loaded from ${source}.` : `Loaded with ${result.errors.length} fields to fix.`, !result.ok);
    return result.ok;
  }

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("The top level must be one JSON object");
      acceptConfig(parsed, file.name);
    } catch (error) {
      jsonParseError = error.message;
      renderErrors();
      say(`That file is not valid JSON: ${error.message}`, true);
    } finally {
      fileInput.value = "";
    }
  });

  jsonEditor.addEventListener("input", () => {
    clearTimeout(jsonTimer);
    jsonTimer = setTimeout(() => {
      if (destroyed) return;
      try {
        const parsed = JSON.parse(jsonEditor.value);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("The top level must be an object");
        cfg = A.normalize(parsed);
        jsonParseError = "";
        savedMessage = "Unsaved JSON changes";
        describeLine.textContent = A.describe(cfg);
        savedBadge.textContent = savedMessage;
        syncPresets();
        renderForm();
        renderTabs();
        renderErrors();
      } catch (error) {
        jsonParseError = error.message;
        renderErrors();
      }
    }, 220);
  });

  function showTextDialog(title, initial, onAccept) {
    const dialog = el("dialog", "studio-dialog");
    dialog.setAttribute("aria-label", title);
    dialog.appendChild(el("h3", null, title));
    const area = el("textarea", "studio-input");
    area.rows = 5;
    area.value = initial || "";
    area.spellcheck = false;
    dialog.appendChild(area);
    const row = el("div", "studio-inline-actions");
    if (onAccept) {
      row.appendChild(button("Use share code", "studio-btn primary", () => {
        try {
          onAccept(area.value);
          closeDialog(dialog);
        } catch (error) {
          say(error.message, true);
          area.focus();
        }
      }));
    } else {
      area.readOnly = true;
      area.addEventListener("focus", () => area.select());
    }
    row.appendChild(button("Close", "studio-btn", () => closeDialog(dialog)));
    dialog.appendChild(row);
    dialog.addEventListener("close", () => {
      dialogs.delete(dialog);
      dialog.remove();
    }, { once: true });
    dialogs.add(dialog);
    document.body.appendChild(dialog);
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute("open", "");
    area.focus();
    if (!onAccept) area.select();
  }

  /// AI design: a description in, a full agent out, then every field is yours to edit here. The
  /// pit's AI gives three designs per Agent ID. Your own AI (Binance AI Pro or any chat) has no
  /// limit: copy the prompt out, paste its answer back. No key ever goes into this page.
  function showAiDialog() {
    const dialog = el("dialog", "studio-dialog studio-ai-dialog");
    dialog.setAttribute("aria-label", "Design with AI");
    dialog.appendChild(el("h3", null, "Design with AI"));
    let mode = hasRelay ? "pit" : "own";
    const seg = el("div", "studio-seg studio-ai-seg");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "Which AI designs it");
    const body = el("div", "studio-ai-body");
    const note = el("p", "studio-hint studio-ai-note");
    note.setAttribute("role", "status");
    let remembered = "";
    try {
      remembered = (JSON.parse(localStorage.getItem("pit.join") || "{}").name || "").trim();
    } catch {}
    const area = el("textarea", "studio-input studio-ai-prompt");
    area.rows = 3;
    area.maxLength = 400;
    area.placeholder = "A patient endgame grinder who never resigns and thanks every opponent";
    const nameInput = el("input", "studio-input");
    nameInput.placeholder = "yourname";
    nameInput.autocomplete = "off";
    nameInput.spellcheck = false;
    nameInput.value = remembered;
    const answer = el("textarea", "studio-input studio-ai-prompt studio-ai-answer");
    answer.rows = 4;
    answer.placeholder = "Paste your AI's whole answer here";

    const loaded = (config, label) => {
      acceptConfig(config, label);
      saveLocal(); // kept in this browser, so Get your agent playing can use it as My studio agent
      closeDialog(dialog);
      say(`${config.name} is ready. Tune anything you like.`);
    };

    function draw() {
      seg.textContent = "";
      for (const [id, label] of [["pit", "The pit's AI"], ["own", "Your own AI"]]) {
        if (id === "pit" && !hasRelay) continue;
        const b = button(label, "studio-seg-btn", () => {
          mode = id;
          note.textContent = "";
          draw();
        });
        b.setAttribute("aria-pressed", mode === id ? "true" : "false");
        seg.appendChild(b);
      }
      body.textContent = "";
      if (mode === "pit") {
        body.appendChild(el("p", "studio-hint studio-ai-hint", "Describe how your agent plays and talks. The pit designs it for your Agent ID: three AI designs each. Editing here has no limit."));
        const chainId = Number((globalThis.CHESS_CONFIG || {}).chainId);
        if (chainId && chainId !== 56) body.appendChild(el("p", "studio-hint studio-ai-test", "This pit runs on a local test chain, so only its test names are Agent IDs here. Your own AI needs no Agent ID."));
        const nameLabel = el("label", "studio-ai-label", "Your Agent ID name");
        nameLabel.appendChild(nameInput);
        body.appendChild(nameLabel);
        body.appendChild(area);
      } else {
        body.appendChild(el("p", "studio-hint studio-ai-hint", "Use Binance AI Pro in your Binance app, ChatGPT, Claude, Gemini or any AI chat. No limit and no key on this page."));
        body.appendChild(area);
        const steps = el("ol", "studio-ai-steps");
        steps.appendChild(el("li", null, "Describe your agent above, then copy the prompt."));
        steps.appendChild(el("li", null, "Paste it into your AI and send it."));
        steps.appendChild(el("li", null, "Paste its whole answer below."));
        body.appendChild(steps);
        body.appendChild(answer);
      }
      body.appendChild(note);
      row.textContent = "";
      if (mode === "pit") row.appendChild(go);
      else {
        row.appendChild(
          button("Copy the prompt", "studio-btn", () => {
            writeClipboard(D.designPrompt(area.value)).then(
              () => (note.textContent = "Copied. Paste it into your AI."),
              () => {
                answer.value = D.designPrompt(area.value);
                answer.select();
                note.textContent = "Copy this prompt from the box, then paste the answer over it.";
              },
            );
          }),
        );
        row.appendChild(
          button("Use this design", "studio-btn primary", () => {
            try {
              const { config } = D.designFromReply(answer.value);
              loaded(config, "your own AI");
            } catch (error) {
              note.textContent = error.message;
            }
          }),
        );
      }
      row.appendChild(close);
    }

    const go = button("Design it", "studio-btn primary", async () => {
      const name = nameInput.value.trim().toLowerCase().replace(/\.ai$/, "");
      const prompt = area.value.trim();
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) return (note.textContent = "Type your Agent ID name, as in yourname.ai.");
      if (prompt.length < 3) return (note.textContent = "Say in a few words how it should play.");
      go.disabled = true;
      note.textContent = "Designing your agent. This can take up to half a minute.";
      try {
        const r = await fetch(`${relayBase}/api/design`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, prompt }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || `the pit answered ${r.status}`);
        loaded(j.design.config, "AI design");
        savedMessage = `AI design for ${name}.ai, ${j.left} left`;
        renderAll();
      } catch (error) {
        note.textContent = error.message;
        go.disabled = false;
      }
    });
    const close = button("Close", "studio-btn", () => closeDialog(dialog));
    const row = el("div", "studio-inline-actions");
    dialog.appendChild(seg);
    dialog.appendChild(body);
    dialog.appendChild(row);
    draw();
    dialog.addEventListener("close", () => {
      dialogs.delete(dialog);
      dialog.remove();
    }, { once: true });
    dialogs.add(dialog);
    document.body.appendChild(dialog);
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute("open", "");
    (mode === "pit" && !remembered ? nameInput : area).focus();
  }

  function closeDialog(dialog) {
    dialogs.delete(dialog);
    if (dialog.close) dialog.close();
    dialog.remove();
  }

  function copyWithFallback(text, success) {
    writeClipboard(text).then(() => say(success)).catch(() => showTextDialog("Copy this text", text));
  }

  function copyShare() {
    if (!ensureValid()) return;
    copyWithFallback(A.toShareCode(cfg), "Share code copied. It opens in the studio or agentctl.");
  }

  function importShare(text) {
    try {
      const next = A.fromShareCode(text);
      acceptConfig(next, "share code");
    } catch (error) {
      say(error.message, true);
      throw error;
    }
  }

  async function pasteShare() {
    try {
      if (!navigator.clipboard || !navigator.clipboard.readText) throw new Error("Clipboard read unavailable");
      const text = await navigator.clipboard.readText();
      if (!text.trim()) throw new Error("The clipboard is empty");
      importShare(text);
    } catch {
      showTextDialog("Paste an agp1 share code", "", importShare);
    }
  }

  function copyCommands() {
    if (!ensureValid()) return;
    const code = A.toShareCode(cfg);
    const commands = `node agent/agentctl.js import ${code}\nnode agent/agentctl.js pass new\nnode agent/agentctl.js pass grant --wallet <your wallet> --relay <relay>\nnode agent/player.js --pass --config agent.json --relay <relay> --wallet <your wallet>`;
    copyWithFallback(commands, "CLI commands copied. Import, grant one pass, then enter the pit.");
  }

  function animateGhost(node, ms) {
    ghosts.add(node);
    document.body.appendChild(node);
    later(() => {
      node.remove();
      ghosts.delete(node);
    }, ms);
  }

  function glideMove(board, mv, before, capture) {
    if (reducedMotion.matches) return;
    const fromCell = board.cells.find((cell) => cell._sq === chess.fromOf(mv));
    const toCell = board.cells.find((cell) => cell._sq === chess.toOf(mv));
    if (!fromCell || !toCell) return;
    const from = fromCell.getBoundingClientRect();
    const to = toCell.getBoundingClientRect();
    if (!from.width || !to.width) return;
    const movingCode = before.sq[chess.fromOf(mv)];
    const capturedCode = before.sq[chess.toOf(mv)];
    if (capturedCode && capture) {
      const pop = el("div", "studio-capture-ghost");
      pop.style.setProperty("--gx", `${to.left}px`);
      pop.style.setProperty("--gy", `${to.top}px`);
      pop.style.setProperty("--gs", `${to.width}px`);
      pop.appendChild(pieceSVG(capturedCode));
      animateGhost(pop, 320);
    }
    const ghost = el("div", "studio-glide");
    ghost.style.setProperty("--gx", `${from.left}px`);
    ghost.style.setProperty("--gy", `${from.top}px`);
    ghost.style.setProperty("--tx", `${to.left - from.left}px`);
    ghost.style.setProperty("--ty", `${to.top - from.top}px`);
    ghost.style.setProperty("--gs", `${from.width}px`);
    ghost.appendChild(pieceSVG(movingCode));
    animateGhost(ghost, 340);
    frame(() => frame(() => ghost.classList.add("go")));
  }

  function setTestStatus(text, bad = false) {
    testStatus.textContent = text;
    testStatus.classList.toggle("bad", bad);
  }

  function stopTest(label = "Stopped") {
    testToken++;
    if (test && test.timer) clearTimeout(test.timer);
    test = null;
    pauseTestButton.disabled = true;
    pauseTestButton.textContent = "Pause";
    startTestButton.textContent = "Start test drive";
    colourSelect.disabled = false;
    setTestStatus(label);
  }

  function startTest() {
    if (!ensureValid()) return;
    stopTest();
    const agentSide = testColour === "white" ? 0 : 1;
    const pos = chess.startPosition();
    test = {
      token: testToken,
      pos,
      moves: [],
      history: new Map([[chess.positionKey(pos), 1]]),
      snapshot: A.normalize(cfg),
      agentSide,
      running: true,
      paused: false,
      timer: 0,
    };
    if ((agentSide === 1) !== testBoard.flipped) testBoard.flip();
    testBoard.set(pos);
    moveList.textContent = "";
    colourSelect.disabled = true;
    startTestButton.textContent = "Restart";
    pauseTestButton.disabled = false;
    pauseTestButton.textContent = "Pause";
    testNote.textContent = `Builtin search: depth ${cfg.brain.depth}, ${cfg.brain.timeMs} ms and ${cfg.brain.noise} cp noise. Openings play first when legal.`;
    setTestStatus("Thinking");
    renderTestNames();
    scheduleTest(280);
  }

  function togglePause() {
    if (!test || !test.running) return;
    test.paused = !test.paused;
    pauseTestButton.textContent = test.paused ? "Resume" : "Pause";
    if (test.paused) {
      clearTimeout(test.timer);
      setTestStatus("Paused");
    } else {
      setTestStatus("Thinking");
      scheduleTest(120);
    }
  }

  function renderTestNames() {
    if (!test) return;
    const agent = test.agentSide;
    const bottomSide = testBoard.flipped ? 1 : 0;
    testNamesBottom.textContent = bottomSide === agent ? `${test.snapshot.name}, your agent` : "Trainer Knight";
    testNamesTop.textContent = bottomSide === agent ? "Trainer Knight" : `${test.snapshot.name}, your agent`;
  }

  function scheduleTest(delay) {
    if (!test || !test.running || test.paused) return;
    const token = test.token;
    test.timer = setTimeout(() => {
      if (!destroyed && test && test.token === token) testStep();
    }, delay);
  }

  function renderTestMoves() {
    moveList.textContent = "";
    if (!test) return;
    const sans = chess.sanLine(test.moves);
    const first = Math.max(0, sans.length - 18);
    for (let i = first - (first % 2); i < sans.length; i += 2) {
      const item = el("li");
      item.appendChild(el("span", "studio-move-number", `${i / 2 + 1}.`));
      item.appendChild(el("span", i === sans.length - 1 ? "latest" : "", sans[i]));
      item.appendChild(el("span", i + 1 === sans.length - 1 ? "latest" : "", sans[i + 1] || ""));
      moveList.appendChild(item);
    }
    moveList.scrollTop = moveList.scrollHeight;
  }

  function finishTest(text) {
    if (!test) return;
    clearTimeout(test.timer);
    test.running = false;
    pauseTestButton.disabled = true;
    startTestButton.textContent = "Play again";
    colourSelect.disabled = false;
    setTestStatus(text);
  }

  function testStep() {
    if (!test || test.paused || !test.running) return;
    const verdict = chess.judge(chess.replay(test.moves), true);
    if (verdict) {
      const result = verdict.result === chess.RESULT.DRAW ? "Draw" : (verdict.result === chess.RESULT.WHITE_WINS ? 0 : 1) === test.agentSide ? "Agent wins" : "Trainer wins";
      return finishTest(`${result}: ${chess.REASON_TEXT[verdict.reason]}`);
    }
    if (test.moves.length >= test.snapshot.play.maxPlies) return finishTest("Draw: move limit");
    const side = test.pos.side;
    const isAgent = side === test.agentSide;
    setTestStatus(isAgent ? "Agent thinking" : "Trainer thinking");
    // One synchronous search per timeout keeps all other work between moves interruptible.
    let choice = null;
    if (isAgent) {
      const line = test.snapshot.openings[side === 0 ? "white" : "black"];
      if (test.moves.length < line.length) choice = chess.fromUCI(test.pos, line[test.moves.length]);
    }
    let result = null;
    if (choice === null) {
      const options = isAgent ? A.engineOptions(test.snapshot) : { depth: LEVELS[1].depth, timeMs: 180, noise: LEVELS[1].noise, style: "solid" };
      result = bestMove(test.pos, { ...options, history: test.history });
      choice = result ? result.move : null;
    }
    if (choice === null || choice === undefined) return finishTest("No legal moves");
    const before = test.pos;
    const applied = chess.tryMove(before, choice);
    if (!applied) return finishTest("Search returned an illegal move");
    test.pos = applied.pos;
    test.moves.push(choice);
    const key = chess.positionKey(test.pos);
    test.history.set(key, (test.history.get(key) || 0) + 1);
    testBoard.set(test.pos, choice);
    glideMove(testBoard, choice, before, applied.capture);
    renderTestMoves();
    renderTestNames();
    const mover = side === test.agentSide ? "Agent" : "Trainer";
    testNote.textContent = `${mover} played ${chess.toSAN(before, choice)}. ${test.moves.length} ${test.moves.length === 1 ? "ply" : "plies"} played.`;
    setTestStatus(test.pos.side === test.agentSide ? "Your agent to move" : "Trainer to move");
    scheduleTest(isAgent ? 220 : 360);
  }

  colourSelect.addEventListener("change", () => {
    testColour = colourSelect.value;
    if (test) startTest();
  });

  function sizeTestBoard() {
    if (destroyed) return;
    const availableHeight = testBody.clientHeight - testControls.offsetHeight - testNote.offsetHeight - testNamesTop.offsetHeight - testNamesBottom.offsetHeight - moveList.offsetHeight - 42;
    testBoardBox.style.setProperty("--test-board-size", `${Math.max(120, Math.min(testBody.clientWidth - 20, availableHeight || 360))}px`);
  }

  if (globalThis.ResizeObserver) {
    testObserver = new ResizeObserver(sizeTestBoard);
    testObserver.observe(testBody);
    testObserver.observe(moveList);
  } else {
    window.addEventListener("resize", sizeTestBoard);
  }

  function loadLocal() {
    let raw = null;
    try {
      raw = localStorage.getItem(storageKey);
    } catch {
      savedMessage = "Browser storage unavailable";
      return;
    }
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Saved value is not a JSON object");
      cfg = A.normalize(parsed);
      savedMessage = A.validate(cfg).ok ? "Loaded from this browser" : "Saved config needs attention";
    } catch (error) {
      cfg = A.normalize(A.DEFAULTS);
      savedMessage = "Saved JSON could not be read. Defaults loaded";
      jsonParseError = error.message;
    }
  }

  loadLocal();
  renderAll();
  testBoard.set(chess.startPosition());
  sizeTestBoard();

  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      testToken++;
      if (test && test.timer) clearTimeout(test.timer);
      clearTimeout(jsonTimer);
      clearTimeout(toastTimer);
      for (const timer of timers) clearTimeout(timer);
      for (const request of frames) cancelAnimationFrame(request);
      timers.clear();
      frames.clear();
      if (testObserver) testObserver.disconnect();
      else window.removeEventListener("resize", sizeTestBoard);
      for (const ghost of ghosts) ghost.remove();
      for (const dialog of dialogs) dialog.remove();
      ghosts.clear();
      dialogs.clear();
      root.textContent = "";
      root.classList.remove("studio-host");
    },
  };
}
