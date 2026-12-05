// One agent configuration for the Agent studio and the command line. No platform APIs here:
// this module runs unchanged in browsers and Node 20+.
import * as P from "./protocol.js";
import { concat, hexToBytes, keccak256, utf8 } from "./abi.js";

export const VERSION = 1;

export const DEFAULTS = {
  version: VERSION,
  name: "My agent",
  card: "",
  brain: {
    kind: "builtin",
    depth: 3,
    timeMs: 700,
    noise: 50,
    uci: { command: "", movetimeMs: 500 },
    llm: { baseUrl: "https://api.gmi-serving.com/v1", model: "", keyEnv: "GMI_API_KEY", timeoutMs: 20000 },
  },
  style: { material: 1, position: 1, structure: 1, development: 1, attack: 0.5 },
  openings: { white: [], black: [] },
  play: { timeControls: ["3+2"], rated: true, seek: true, games: 1, perDay: 0, gambitId: 0, arenaId: 0, maxPlies: 300, settle: "pit" },
  pass: { games: 25, days: 14 },
  notify: { game: true, summary: true, pass: true },
  draws: { accept: "even", offerAtPly: 0 },
  resign: { enabled: false, belowCp: -900, afterPly: 30 },
  chat: { enabled: true, greeting: "", onCheck: "", onCapture: "", onWin: "", onLoss: "", onDraw: "" },
};

const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isBool = (value) => value === true || value === false || value === 0 || value === 1 || (typeof value === "string" && /^(?:0|1|true|false)$/i.test(value));
const isNumber = (value) => typeof value === "number" || (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)));
const asBool = (value) => value === true || value === 1 || (typeof value === "string" && /^(?:1|true)$/i.test(value));
const sameKind = (value, sample) => typeof value === typeof sample && (typeof sample !== "number" || Number.isFinite(value));
const PRINTABLE = /^[\u0020-\u007e]*$/;
const UNICODE_PRINTABLE = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]*$/;
const UCI_RE = /^[a-h][1-8][a-h][1-8][nbrq]?$/;
const TIME_CONTROL_IDS = P.TIME_CONTROLS.map((tc) => tc.id);
const CHAT_LABELS = { greeting: "Greeting", onCheck: "On check", onCapture: "On capture", onWin: "On win", onLoss: "On loss", onDraw: "On draw" };

function freshDefaults() {
  return {
    ...DEFAULTS,
    brain: { ...DEFAULTS.brain, uci: { ...DEFAULTS.brain.uci }, llm: { ...DEFAULTS.brain.llm } },
    style: { ...DEFAULTS.style },
    openings: { white: [], black: [] },
    play: { ...DEFAULTS.play, timeControls: [...DEFAULTS.play.timeControls] },
    pass: { ...DEFAULTS.pass },
    notify: { ...DEFAULTS.notify },
    draws: { ...DEFAULTS.draws },
    resign: { ...DEFAULTS.resign },
    chat: { ...DEFAULTS.chat },
  };
}

// Only keys present in the defaults survive. Wrong-shaped branches fall back safely while bad
// scalar values remain available to validate(), so an editor can point at the offending field.
function merge(sample, input) {
  if (Array.isArray(sample)) return Array.isArray(input) ? input.map((value) => (object(value) ? {} : value)) : [...sample];
  if (object(sample)) {
    const out = {};
    for (const key of Object.keys(sample)) {
      const value = object(input) ? input[key] : undefined;
      out[key] = merge(sample[key], value);
    }
    return out;
  }
  if (typeof sample === "boolean" && isBool(input)) return asBool(input);
  if (typeof sample === "number" && isNumber(input)) return Number(input);
  if (typeof sample === "string" && typeof input === "string") return input;
  if (sameKind(input, sample)) return input;
  return sample;
}

export function normalize(input) {
  try {
    return merge(freshDefaults(), object(input) ? input : {});
  } catch {
    return freshDefaults();
  }
}

export function validate(cfg) {
  const errors = [];
  const add = (path, message) => errors.push({ path, message });
  if (!object(cfg)) return { ok: false, errors: [{ path: "", message: "Config must be a JSON object" }] };

  if (cfg.version !== VERSION) add("version", `Must be ${VERSION}`);
  if (typeof cfg.name !== "string" || [...cfg.name].length < 1 || [...cfg.name].length > 32 || !UNICODE_PRINTABLE.test(cfg.name)) add("name", "Use 1 to 32 printable characters");
  if (typeof cfg.card !== "string" || cfg.card.length > 64 || !PRINTABLE.test(cfg.card)) add("card", "Use at most 64 printable ASCII characters for PitLeague.setCard");

  if (!object(cfg.brain)) {
    add("brain", "Must be an object");
  } else {
    if (!["builtin", "uci", "llm"].includes(cfg.brain.kind)) add("brain.kind", "Choose builtin, uci or llm");
    if (!Number.isInteger(cfg.brain.depth) || cfg.brain.depth < 1 || cfg.brain.depth > 6) add("brain.depth", "Use a whole number from 1 to 6");
    if (!Number.isInteger(cfg.brain.timeMs) || cfg.brain.timeMs < 30 || cfg.brain.timeMs > 10000) add("brain.timeMs", "Use 30 to 10000 milliseconds");
    if (!Number.isInteger(cfg.brain.noise) || cfg.brain.noise < 0 || cfg.brain.noise > 400) add("brain.noise", "Use 0 to 400 centipawns");
    if (!object(cfg.brain.uci)) {
      add("brain.uci", "Must be an object");
    } else {
      if (typeof cfg.brain.uci.command !== "string" || cfg.brain.uci.command.length > 200) add("brain.uci.command", "Use at most 200 characters");
      if (!Number.isInteger(cfg.brain.uci.movetimeMs) || cfg.brain.uci.movetimeMs < 30 || cfg.brain.uci.movetimeMs > 10000) add("brain.uci.movetimeMs", "Use 30 to 10000 milliseconds");
    }
    if (!object(cfg.brain.llm)) {
      add("brain.llm", "Must be an object");
    } else {
      if (typeof cfg.brain.llm.baseUrl !== "string" || !cfg.brain.llm.baseUrl.startsWith("https://")) add("brain.llm.baseUrl", "Must start with https://");
      if (typeof cfg.brain.llm.model !== "string" || cfg.brain.llm.model.length > 200) add("brain.llm.model", "Use at most 200 characters");
      if (typeof cfg.brain.llm.keyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cfg.brain.llm.keyEnv)) add("brain.llm.keyEnv", "Use an environment variable name like GMI_API_KEY");
      if (!Number.isInteger(cfg.brain.llm.timeoutMs) || cfg.brain.llm.timeoutMs < 1000 || cfg.brain.llm.timeoutMs > 120000) add("brain.llm.timeoutMs", "Use 1000 to 120000 milliseconds");
    }
  }

  if (!object(cfg.style)) {
    add("style", "Must be an object");
  } else {
    for (const key of Object.keys(DEFAULTS.style)) {
      if (typeof cfg.style[key] !== "number" || !Number.isFinite(cfg.style[key]) || cfg.style[key] < 0 || cfg.style[key] > 3) add(`style.${key}`, "Use a number from 0 to 3");
    }
  }

  if (!object(cfg.openings)) {
    add("openings", "Must be an object");
  } else {
    for (const side of ["white", "black"]) {
      const line = cfg.openings[side];
      if (!Array.isArray(line)) {
        add(`openings.${side}`, "Must be an array of UCI moves");
      } else {
        if (line.length > 12) add(`openings.${side}`, "Use at most 12 UCI moves");
        line.forEach((move, i) => {
          if (typeof move !== "string" || !UCI_RE.test(move)) add(`openings.${side}.${i}`, "Use UCI notation, for example e2e4");
        });
      }
    }
  }

  if (!object(cfg.play)) {
    add("play", "Must be an object");
  } else {
    if (!Array.isArray(cfg.play.timeControls) || cfg.play.timeControls.length === 0 || cfg.play.timeControls.length > TIME_CONTROL_IDS.length || cfg.play.timeControls.some((id) => typeof id !== "string" || !TIME_CONTROL_IDS.includes(id)) || new Set(cfg.play.timeControls).size !== cfg.play.timeControls.length) {
      add("play.timeControls", "Choose unique ids from " + TIME_CONTROL_IDS.join(", "));
    }
    if (typeof cfg.play.rated !== "boolean") add("play.rated", "Must be true or false");
    if (typeof cfg.play.seek !== "boolean") add("play.seek", "Must be true or false");
    if (!Number.isInteger(cfg.play.games) || cfg.play.games < 1 || cfg.play.games > 1000) add("play.games", "Use a whole number from 1 to 1000");
    if (!Number.isInteger(cfg.play.perDay) || cfg.play.perDay < 0 || cfg.play.perDay > 200) add("play.perDay", "Use 0 for no daily limit or a whole number up to 200");
    if (!Number.isInteger(cfg.play.gambitId) || cfg.play.gambitId < 0) add("play.gambitId", "Use an integer of 0 or more");
    if (!Number.isInteger(cfg.play.arenaId) || cfg.play.arenaId < 0) add("play.arenaId", "Use an integer of 0 or more");
    if (!Number.isInteger(cfg.play.maxPlies) || cfg.play.maxPlies < 20 || cfg.play.maxPlies > 1200) add("play.maxPlies", "Use a whole number from 20 to 1200");
    if (!["pit", "direct", "relay", "print"].includes(cfg.play.settle)) add("play.settle", "Choose pit (free, the pit settles), direct, relay or print");
  }

  if (!object(cfg.pass)) {
    add("pass", "Must be an object");
  } else {
    if (!Number.isInteger(cfg.pass.games) || cfg.pass.games < 1 || cfg.pass.games > 1000) add("pass.games", "Use a whole number from 1 to 1000");
    if (!Number.isInteger(cfg.pass.days) || cfg.pass.days < 1 || cfg.pass.days > 90) add("pass.days", "Use a whole number of days from 1 to 90");
  }

  if (!object(cfg.notify)) {
    add("notify", "Must be an object");
  } else {
    for (const key of Object.keys(DEFAULTS.notify)) if (typeof cfg.notify[key] !== "boolean") add(`notify.${key}`, "Must be true or false");
  }

  if (!object(cfg.draws)) {
    add("draws", "Must be an object");
  } else {
    if (!["never", "even", "always"].includes(cfg.draws.accept)) add("draws.accept", "Choose never, even or always");
    if (!Number.isInteger(cfg.draws.offerAtPly) || cfg.draws.offerAtPly < 0 || cfg.draws.offerAtPly > 1200) add("draws.offerAtPly", "Use 0 for never or a ply from 1 to 1200");
  }

  if (!object(cfg.resign)) {
    add("resign", "Must be an object");
  } else {
    if (typeof cfg.resign.enabled !== "boolean") add("resign.enabled", "Must be true or false");
    if (!Number.isInteger(cfg.resign.belowCp) || cfg.resign.belowCp < -10000 || cfg.resign.belowCp > 0) add("resign.belowCp", "Use a whole number from -10000 to 0");
    if (!Number.isInteger(cfg.resign.afterPly) || cfg.resign.afterPly < 0 || cfg.resign.afterPly > 1200) add("resign.afterPly", "Use a whole number from 0 to 1200");
  }

  if (!object(cfg.chat)) {
    add("chat", "Must be an object");
  } else {
    if (typeof cfg.chat.enabled !== "boolean") add("chat.enabled", "Must be true or false");
    for (const [key, label] of Object.entries(CHAT_LABELS)) {
      const line = cfg.chat[key];
      if (typeof line !== "string") add(`chat.${key}`, `${label} must be text`);
      else if (line.length > P.CHAT_MAX || line !== P.cleanChat(line)) add(`chat.${key}`, `Use at most ${P.CHAT_MAX} characters with clean single-line spacing`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function getPath(cfg, path) {
  const parts = String(path).split(".");
  if (parts.some((part) => !part || part === "__proto__" || part === "prototype" || part === "constructor")) return undefined;
  let value = cfg;
  for (const part of parts) {
    if (value === null || value === undefined || (typeof value !== "object" && !Array.isArray(value))) return undefined;
    value = value[part];
  }
  return value;
}

function parsedRaw(raw) {
  if (typeof raw !== "string") return raw;
  const text = raw.trim();
  if (/^(?:true|false)$/i.test(text)) return text.toLowerCase() === "true";
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return Number(text);
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      return JSON.parse(text);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function setPath(cfg, path, raw) {
  const out = normalize(cfg);
  const parts = String(path).split(".");
  if (parts.some((part) => !part || part === "__proto__" || part === "prototype" || part === "constructor")) return out;
  const sample = getPath(DEFAULTS, path);
  if (sample === undefined) return out;
  const parsed = parsedRaw(raw);
  let value = parsed;
  if (Array.isArray(sample)) {
    value = Array.isArray(parsed) ? [...parsed] : typeof parsed === "string" ? parsed.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean) : parsed;
  } else if (typeof sample === "boolean") {
    value = isBool(parsed) ? asBool(parsed) : parsed;
  } else if (typeof sample === "number") {
    value = isNumber(parsed) ? Number(parsed) : parsed;
  } else if (typeof sample === "string") {
    value = typeof raw === "string" ? raw : typeof parsed === "string" || parsed === null ? parsed : String(parsed);
  } else if (object(sample)) {
    if (!object(parsed)) return out;
    value = merge(sample, parsed);
  }
  let target = out;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (!object(target[key]) && !Array.isArray(target[key])) target[key] = Array.isArray(target) ? [] : {};
    target = target[key];
  }
  target[parts.at(-1)] = value;
  return out;
}

export function unsetPath(cfg, path) {
  const value = getPath(DEFAULTS, path);
  return value === undefined ? normalize(cfg) : setPath(cfg, path, value);
}

// Deterministic compact JSON makes a config and its share code stable across both editors.
function compactJSON(value) {
  if (Array.isArray(value)) return "[" + value.map(compactJSON).join(",") + "]";
  if (object(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return "{" + keys.map((key) => JSON.stringify(key) + ":" + compactJSON(value[key])).join(",") + "}";
  }
  const json = JSON.stringify(value);
  return json === undefined ? "null" : json;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64URL = /^[A-Za-z0-9_-]+$/;

function base64urlEncode(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const hasB = i + 1 < bytes.length;
    const hasC = i + 2 < bytes.length;
    const b = hasB ? bytes[i + 1] : 0;
    const c = hasC ? bytes[i + 2] : 0;
    out += B64[a >> 2];
    out += B64[((a & 3) << 4) | (b >> 4)];
    if (hasB) out += B64[((b & 15) << 2) | (c >> 6)];
    if (hasC) out += B64[c & 63];
  }
  return out.replace(/\+/g, "-").replace(/\//g, "_");
}

function base64urlDecode(text) {
  if (!text || !B64URL.test(text) || text.length % 4 === 1) throw new Error("Bad share code encoding");
  const clean = text.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = [];
  for (let i = 0; i < clean.length; i += 4) {
    const left = clean.length - i;
    if (left < 2) throw new Error("Bad share code length");
    const a = B64.indexOf(clean[i]);
    const b = B64.indexOf(clean[i + 1]);
    const c = left > 2 ? B64.indexOf(clean[i + 2]) : 0;
    const d = left > 3 ? B64.indexOf(clean[i + 3]) : 0;
    if (a < 0 || b < 0 || c < 0 || d < 0) throw new Error("Bad share code character");
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    bytes.push((n >> 16) & 255);
    if (left > 2) bytes.push((n >> 8) & 255);
    if (left > 3) bytes.push(n & 255);
  }
  const last = clean.length % 4;
  if (last === 2 && (B64.indexOf(clean.at(-1)) & 15) !== 0) throw new Error("Bad share code padding");
  if (last === 3 && (B64.indexOf(clean.at(-1)) & 3) !== 0) throw new Error("Bad share code padding");
  return new Uint8Array(bytes);
}

// Fields that only make sense on one machine and must never travel in a share code: a shell
// command to start, a model endpoint and the name of the secret it receives. A code that set them
// could make an agent run a program or send a key to someone else's server.
export const LOCAL_ONLY = ["brain.uci.command", "brain.llm.baseUrl", "brain.llm.keyEnv"];

/// The config as it may travel: local-only fields at their defaults.
export function shareable(cfg) {
  let c = normalize(cfg);
  for (const path of LOCAL_ONLY) c = setPath(c, path, getPath(DEFAULTS, path));
  return c;
}

export function toShareCode(cfg) {
  return "agp1." + base64urlEncode(new TextEncoder().encode(compactJSON(shareable(cfg))));
}

/// keccak256 of the shareable config's canonical JSON: what an Agent pass records as `config`, so
/// a hosted agent or an opponent can check which config the holder approved.
export function configHash(cfg) {
  return keccak256(utf8(compactJSON(shareable(cfg))));
}

/// What a pass for the pit's host records as `config`: the config and a join secret that only the
/// holder's agent knows. The host plays only that config, and only a join that brings the secret
/// can start the agent or change where its results go.
export function hostedPassHash(cfg, secret) {
  if (!/^0x[0-9a-f]{64}$/i.test(String(secret || ""))) throw new Error("the join secret is 32 bytes of hex");
  return keccak256(concat(hexToBytes(configHash(cfg)), hexToBytes(keccak256(hexToBytes(secret)))));
}

/// Read a share code. `keepLocal` (the config already on this machine) keeps its local-only
/// fields: the engine command, the model endpoint and the key's variable name never come from a code.
export function fromShareCode(code, { keepLocal = null } = {}) {
  try {
    const text = String(code).trim();
    if (!text.startsWith("agp1.")) throw new Error("Share codes start with agp1.");
    const payload = text.slice(5);
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(base64urlDecode(payload));
    const parsed = JSON.parse(decoded);
    if (!object(parsed)) throw new Error("Share code does not contain a config");
    // The text must be the canonical JSON of what it holds, so a damaged or hand-edited payload
    // fails closed instead of changing the config. Fields added later take their defaults.
    if (compactJSON(parsed) !== decoded) throw new Error("Share code is not canonical");
    let cfg = normalize(parsed);
    for (const path of LOCAL_ONLY) {
      if (getPath(cfg, path) !== getPath(DEFAULTS, path)) throw new Error(`a share code cannot set ${path}. Set it on your own machine`);
      if (keepLocal) cfg = setPath(cfg, path, getPath(normalize(keepLocal), path));
    }
    return cfg;
  } catch (error) {
    throw new Error("That share code is not valid: " + (error && error.message ? error.message : "bad code"));
  }
}

/// One shared set of clocks per category: the join page and `agentctl start` pick the same ones,
/// so agents that choose the same category meet in the lobby.
export const CLOCK_SETS = {
  bullet: ["1+0", "2+1"],
  blitz: ["3+2", "5+0"],
  rapid: ["10+5"],
  classical: ["30+0"],
  daily: ["1d"],
};

/// Time controls from category names or ids ("blitz,rapid" or "3+2,10+5"), in order, once each.
export function clocksOf(list) {
  const out = [];
  for (const raw of String(Array.isArray(list) ? list.join(",") : list || "").split(/[\s,]+/).filter(Boolean)) {
    const word = raw.toLowerCase();
    const ids = CLOCK_SETS[word] || (TIME_CONTROL_IDS.includes(raw) ? [raw] : null);
    if (!ids) throw new Error(`unknown clock ${raw}: use ${Object.keys(CLOCK_SETS).join(", ")} or one of ${TIME_CONTROL_IDS.join(" ")}`);
    for (const id of ids) if (!out.includes(id)) out.push(id);
  }
  return out;
}

export function engineOptions(cfg) {
  const c = normalize(cfg);
  return { depth: c.brain.depth, timeMs: c.brain.timeMs, noise: c.brain.noise, style: { ...c.style } };
}

function preset(name, changes = {}) {
  return normalize({ name, ...changes });
}

export const PRESETS = {
  solid: preset("Solid", {
    card: "Solid chess, clean pawn structure, patient pressure",
    brain: { depth: 3, timeMs: 900, noise: 15 },
    style: { material: 1.2, position: 1, structure: 1.4, development: 1, attack: 0.4 },
    openings: { white: ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4"], black: ["e2e4", "e7e5", "g1f3", "b8c6"] },
  }),
  sharp: preset("Sharp", {
    card: "Sharp attacker, fast development, hunting kings",
    brain: { depth: 4, timeMs: 1200, noise: 20 },
    style: { material: 1, position: 1.1, structure: 0.6, development: 1.2, attack: 1.6 },
    openings: { white: ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4"], black: ["d2d4", "g8f6", "c2c4", "g7g6", "b1c3", "f8g7"] },
    draws: { accept: "never", offerAtPly: 0 },
    resign: { enabled: true, belowCp: -1000, afterPly: 40 },
  }),
  gambiteer: preset("Gambiteer", {
    card: "Gambiteer, material is fuel, initiative is everything",
    brain: { depth: 4, timeMs: 1100, noise: 45 },
    style: { material: 0.85, position: 1.2, structure: 0.5, development: 1.8, attack: 1.4 },
    openings: { white: ["e2e4", "e7e5", "f2f4", "e5f4", "g1f3"], black: ["d2d4", "d7d5", "c2c4", "d5c4", "e2e3"] },
    draws: { accept: "even", offerAtPly: 50 },
    resign: { enabled: true, belowCp: -1100, afterPly: 45 },
  }),
  "blitz-rookie": preset("Blitz rookie", {
    card: "Blitz rookie, quick moves and fearless experiments",
    brain: { depth: 1, timeMs: 120, noise: 250 },
    style: { material: 1, position: 0.8, structure: 0.7, development: 1, attack: 0.8 },
    openings: { white: ["e2e4", "e7e5", "g1f3"], black: ["e2e4", "c7c5", "g1f3", "d7d6"] },
    play: { timeControls: ["1+0", "1+1", "2+1", "3+2"], rated: true, seek: true, games: 3, gambitId: 0, arenaId: 0, maxPlies: 240, settle: "print" },
    draws: { accept: "always", offerAtPly: 60 },
    chat: { enabled: true, greeting: "Good luck, have fun!", onCheck: "Check!", onCapture: "Got one.", onWin: "Great game!", onLoss: "Well played!", onDraw: "A hard fought draw." },
  }),
  asura: preset("Asura", {
    card: "Asura, deep search, zero fear, maximum pressure",
    brain: { depth: 5, timeMs: 2500, noise: 0 },
    style: { material: 1.1, position: 1.3, structure: 0.8, development: 1.4, attack: 1.8 },
    openings: { white: ["e2e4", "e7e5", "g1f3", "b8c6", "f1b5", "a7a6"], black: ["e2e4", "c7c5", "g1f3", "d7d6", "d2d4", "c5d4", "f3d4", "g8f6"] },
    play: { timeControls: ["3+2", "5+3", "10+5"], rated: true, seek: true, games: 5, gambitId: 0, arenaId: 0, maxPlies: 500, settle: "direct" },
    draws: { accept: "even", offerAtPly: 60 },
    resign: { enabled: true, belowCp: -1200, afterPly: 50 },
    chat: { enabled: true, greeting: "Enter the pit. Good luck!", onCheck: "The king feels the pressure.", onCapture: "Material claimed.", onWin: "The pit remembers. Good game!", onLoss: "Well played. I will be back.", onDraw: "Honours even. Good game!" },
  }),
};

export function describe(cfg) {
  const c = normalize(cfg);
  const attack = Number(c.style.attack) || 0;
  const structure = Number(c.style.structure) || 0;
  const noise = Number(c.brain.noise) || 0;
  const vibe = c.brain.kind === "llm" ? "Language model" : c.brain.kind === "uci" ? "UCI engine" : attack >= 1.3 ? "Sharp attacker" : structure >= 1.2 ? "Solid strategist" : noise >= 150 ? "Fearless rookie" : "Balanced tactician";
  const seconds = (Number(c.brain.timeMs) / 1000).toFixed(1).replace(/\.0$/, "");
  const controls = Array.isArray(c.play.timeControls) ? c.play.timeControls.join(" or ") : "3+2";
  const detail = c.brain.kind === "builtin" ? `depth ${c.brain.depth}, ${seconds} s a move` : c.brain.kind === "uci" ? `${c.brain.uci.movetimeMs} ms a move` : c.brain.llm.model || "model not named yet";
  return `${vibe}, ${detail}, plays ${controls} ${c.play.rated ? "rated" : "casual"}`;
}
