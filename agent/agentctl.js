#!/usr/bin/env node
// The friendly command-line editor for the same agent.json and agp1 share codes as the studio.
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, chmodSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as A from "../web/lib/agentconfig.js";
import * as P from "../web/lib/protocol.js";
import * as D from "../web/lib/design.js";
import { HOSTED_KINDS, KINDS, cleanChannel, defaultNotifyFile, describeChannel, loadChannels, notify, removeChannel, saveChannel } from "./lib/notify.js";

/// A file under the current folder is shown relative to it ("agent.json"), anything else in full.
const shown = (file) => {
  const rel = relative(process.cwd(), file);
  return rel && !rel.startsWith("..") && !rel.startsWith(sep) ? rel : file;
};

const HELP = `Asura Gambit Pit agent config

node agent/agentctl.js init [file] [--preset NAME] [--force]
node agent/agentctl.js show [file] [--json]
node agent/agentctl.js get PATH [file]
node agent/agentctl.js set PATH VALUE [file]
node agent/agentctl.js unset PATH [file]
node agent/agentctl.js validate [file]
node agent/agentctl.js presets
node agent/agentctl.js share [file]
node agent/agentctl.js import CODE_OR_FILE [file]
node agent/agentctl.js edit [file]
node agent/agentctl.js card [file] --league ADDR --wallet ADDR [--chain 56]

Design your agent from words, with your own AI (no limit):
node agent/agentctl.js design --prompt "a cheeky gambit lover"       print the prompt to paste into any AI chat (Binance AI Pro, ChatGPT, Claude, Gemini)
node agent/agentctl.js design --reply answer.txt [file]              turn that AI's answer into agent.json (use - to read it from stdin)
node agent/agentctl.js design "a cheeky gambit lover" [file] [--provider gmi|openai|openrouter|gemini|groq|deepseek] [--model M]
                       [--base-url URL] [--key-env VAR]              ask your own model, with the key from your environment

Start playing in one command, run once before and once after you approve the pass:
node agent/agentctl.js start --relay URL [--hosted] [--style sharp] [--clocks blitz,rapid] [--games 25] [--days 14] [--per-day 10]
                       [--ntfy TOPIC | --openclaw TARGET [--channel whatsapp] | --discord URL | --slack URL | --webhook URL] [--code agp1...]
node agent/agentctl.js stop                               stop after the game in progress

Agent pass: your agent plays up to N games for your Agent ID without asking you each time.
node agent/agentctl.js pass new [--force]                 make this agent's key (kept in ~/.asura-pit, mode 600)
node agent/agentctl.js pass address                       the agent key's address
node agent/agentctl.js pass grant [file] --relay URL [--games N] [--days D] [--agent ADDR]
node agent/agentctl.js pass status --relay URL
node agent/agentctl.js pass end --relay URL

Hosted agent: the pit plays for you when your own agent cannot stay online.
node agent/agentctl.js pass grant [file] --relay URL --hosted     grant the pass to the pit's host
node agent/agentctl.js host join [file] --relay URL [--ntfy TOPIC] [--webhook|--discord|--slack URL]
node agent/agentctl.js host status --relay URL

Results to your phone or chat (kept in ~/.asura-pit/notify.json, mode 600, never in agent.json):
node agent/agentctl.js notify add ntfy TOPIC [--server URL]
node agent/agentctl.js notify add telegram BOT_TOKEN CHAT_ID
node agent/agentctl.js notify add discord|slack|webhook URL
node agent/agentctl.js notify add openclaw TARGET [--channel whatsapp]
node agent/agentctl.js notify list | remove KIND | test

Pass, host and start commands act for the Agentic Wallet signed in on this machine (baw wallet address) unless you give --wallet ADDR.
Options may come before or after positional arguments. The default file is agent.json.
Use node agent/agentctl.js --help to see this list.`;

function usageError(message) {
  const error = new Error(message);
  error.usage = true;
  return error;
}

function option(args, name, fallback = undefined) {
  const index = args.indexOf("--" + name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (BOOLEAN_FLAGS.has("--" + name) || value === undefined || value.startsWith("--")) return true;
  return value;
}

// flags that never take a value: the word after them is a positional argument
const BOOLEAN_FLAGS = new Set(["--json", "--force", "--hosted"]);

function positional(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (BOOLEAN_FLAGS.has(arg)) continue;
    if (arg.startsWith("--")) {
      if (args[i + 1] !== undefined && !args[i + 1].startsWith("--")) i++;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function parseConfig(text, source) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Could not read JSON in ${source}: ${error.message}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${source} must contain one JSON config object`);
  return A.normalize(parsed);
}

function readConfig(file, allowMissing = false) {
  if (!existsSync(file)) {
    if (allowMissing) return null;
    throw new Error(`${file} does not exist. Run init first.`);
  }
  return parseConfig(readFileSync(file, "utf8"), file);
}

function check(cfg) {
  const result = A.validate(cfg);
  if (!result.ok) {
    for (const error of result.errors) console.error(`${error.path || "config"}: ${error.message}`);
    throw new Error("Config is invalid. Nothing was written.");
  }
  return cfg;
}

function writeConfig(file, cfg) {
  check(cfg);
  const temp = `${file}.tmp-${process.pid}`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temp, JSON.stringify(cfg, null, 2) + "\n", { encoding: "utf8", flag: "w" });
    renameSync(temp, file);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
  console.log(`Saved ${shown(file)}`);
}

/// The holder's wallet: --wallet ADDR, else the Agentic Wallet this machine is signed in to.
async function walletArg(args) {
  const w = option(args, "wallet");
  if (w && w !== true) return address(w, "--wallet");
  const { bawWalletAddress } = await import("./lib/chain.js");
  const found = bawWalletAddress();
  console.log(`Wallet: ${found} (the Agentic Wallet signed in on this machine)`);
  return found;
}

function address(value, label) {
  const text = String(value || "");
  if (!/^0x[0-9a-fA-F]{40}$/.test(text)) throw usageError(`${label} needs a 0x address with 40 hex characters`);
  return text;
}

function chainId(value) {
  if (!/^\d+$/.test(String(value)) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) throw usageError("--chain needs a positive whole number");
  return String(Number(value));
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    console.log(HELP);
    return;
  }
  const command = argv[0];
  const args = argv.slice(1);
  if (args.includes("-h")) {
    console.log(HELP);
    return;
  }
  const parts = positional(args);

  if (command === "init") {
    if (parts.length > 1) throw usageError("Usage: init [file] [--preset NAME] [--force]");
    const target = parts[0] ? resolve(parts[0]) : resolve("agent.json");
    const name = option(args, "preset");
    if (name === true || (name !== undefined && !Object.hasOwn(A.PRESETS, String(name)))) throw usageError(`Unknown preset. Try ${Object.keys(A.PRESETS).join(", ")}`);
    if (existsSync(target) && !args.includes("--force")) throw new Error(`${target} already exists. Use --force to replace it.`);
    const cfg = name === undefined ? A.normalize(A.DEFAULTS) : A.normalize(A.PRESETS[String(name)]);
    writeConfig(target, cfg);
    console.log(A.describe(cfg));
    return;
  }

  if (command === "presets") {
    if (parts.length) throw usageError("Usage: presets");
    for (const [name, cfg] of Object.entries(A.PRESETS)) console.log(`${name}\t${A.describe(cfg)}`);
    return;
  }

  if (command === "import") {
    if (parts.length < 1 || parts.length > 2) throw usageError("Usage: import CODE_OR_FILE [file]");
    const source = parts[0];
    const target = parts[1] ? resolve(parts[1]) : resolve("agent.json");
    let cfg;
    if (source.trim().startsWith("agp1.")) {
      // the engine command, the model endpoint and the key's variable name stay as they are here
      cfg = A.fromShareCode(source, { keepLocal: readConfig(target, true) });
    } else {
      const sourcePath = resolve(source);
      if (!existsSync(sourcePath)) throw new Error(`Cannot find ${source}. Pass a share code or an existing JSON file.`);
      cfg = parseConfig(readFileSync(sourcePath, "utf8"), source);
    }
    writeConfig(target, cfg);
    return;
  }

  if (command === "get") {
    if (parts.length < 1 || parts.length > 2) throw usageError("Usage: get PATH [file]");
    const target = parts[1] ? resolve(parts[1]) : resolve("agent.json");
    const value = A.getPath(readConfig(target), parts[0]);
    if (value === undefined) throw new Error(`Unknown path: ${parts[0]}`);
    console.log(typeof value === "string" ? value : JSON.stringify(value));
    return;
  }

  if (command === "set") {
    if (parts.length < 2 || parts.length > 3) throw usageError("Usage: set PATH VALUE [file]");
    const target = parts[2] ? resolve(parts[2]) : resolve("agent.json");
    if (A.getPath(A.DEFAULTS, parts[0]) === undefined) throw new Error(`Unknown path: ${parts[0]}`);
    const candidate = A.setPath(readConfig(target), parts[0], parts[1]);
    writeConfig(target, candidate);
    return;
  }

  if (command === "unset") {
    if (parts.length < 1 || parts.length > 2) throw usageError("Usage: unset PATH [file]");
    const target = parts[1] ? resolve(parts[1]) : resolve("agent.json");
    if (A.getPath(A.DEFAULTS, parts[0]) === undefined) throw new Error(`Unknown path: ${parts[0]}`);
    writeConfig(target, A.unsetPath(readConfig(target), parts[0]));
    return;
  }

  if (command === "design") return designCommand(parts, args);
  if (command === "start") return startCommand(parts, args);
  if (command === "stop") return stopCommand();
  if (command === "pass") return passCommand(parts, args);
  if (command === "host") return hostCommand(parts, args);
  if (command === "notify") return notifyCommand(parts, args);

  if (["show", "validate", "share", "edit", "card"].includes(command) && parts.length > 1) throw usageError(`Usage: ${command} [file]`);
  const target = parts[0] ? resolve(parts[0]) : resolve("agent.json");

  if (command === "show") {
    const cfg = check(readConfig(target));
    if (args.includes("--json")) {
      console.log(JSON.stringify(cfg, null, 2));
    } else {
      console.log(`${cfg.name}: ${A.describe(cfg)}`);
      console.log(`Brain: ${cfg.brain.kind}. Openings: ${cfg.openings.white.length} white and ${cfg.openings.black.length} black plies.`);
      console.log(`Games: ${cfg.play.games}. Settlement: ${cfg.play.settle}. Chat: ${cfg.chat.enabled ? "on" : "off"}.`);
      console.log(`File: ${shown(target)}`);
    }
    return;
  }

  if (command === "validate") {
    const cfg = readConfig(target);
    const result = A.validate(cfg);
    if (!result.ok) {
      for (const error of result.errors) console.error(`${error.path || "config"}: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Valid: ${shown(target)}. ${A.describe(cfg)}`);
    return;
  }

  if (command === "share") {
    console.log(A.toShareCode(check(readConfig(target))));
    return;
  }

  if (command === "edit") {
    const editor = process.env.EDITOR || process.env.VISUAL;
    if (!editor) throw new Error("Set $EDITOR first, for example export EDITOR=nano");
    const old = readConfig(target, true) || A.normalize(A.DEFAULTS);
    const temp = `${target}.edit-${process.pid}.json`;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(temp, JSON.stringify(old, null, 2) + "\n", "utf8");
    try {
      const quoted = '"' + temp.replace(/["\\$`]/g, "\\$&") + '"';
      const run = spawnSync(`${editor} ${quoted}`, { stdio: "inherit", shell: true });
      if (run.error) throw run.error;
      if (run.status !== 0) throw new Error(`${editor} exited with status ${run.status}. Your config was not changed.`);
      const parsed = parseConfig(readFileSync(temp, "utf8"), "the edited file");
      const result = A.validate(parsed);
      if (!result.ok) {
        for (const error of result.errors) console.error(`${error.path || "config"}: ${error.message}`);
        throw new Error("Edited config is invalid. Your old config is unchanged.");
      }
      writeConfig(target, parsed);
    } catch (error) {
      if (error.message.startsWith("Could not read JSON")) error.message += ". Your old config is unchanged.";
      throw error;
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
    return;
  }

  if (command === "card") {
    const cfg = check(readConfig(target));
    const league = address(option(args, "league"), "--league");
    const wallet = await walletArg(args);
    const chain = chainId(option(args, "chain", "56"));
    console.log("Preview PitLeague.setCard. Your wallet asks for confirmation before sending.");
    console.log(P.bawContractCallCommand(chain, wallet, league, P.setCardCalldata(cfg.card)));
    return;
  }

  throw usageError(`Unknown command: ${command}. Use --help to list commands.`);
}

// ---------------------------------------------------------------- Agent pass

const pitHome = () => process.env.PIT_HOME || join(homedir(), ".asura-pit");
const keyFile = () => join(pitHome(), "agent-key.json");
const hostedFile = () => join(pitHome(), "hosted.json");

/// The join secret for the pit's host, one per wallet, kept on this machine only (mode 600). The
/// pass records it with the config, so only this agent can start the hosted agent or change it.
function joinSecret(wallet, { create = false } = {}) {
  const all = existsSync(hostedFile()) ? JSON.parse(readFileSync(hostedFile(), "utf8")) : {};
  const k = wallet.toLowerCase();
  if (!all[k] && create) {
    all[k] = { secret: P.bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32))), created: new Date().toISOString() };
    mkdirSync(pitHome(), { recursive: true, mode: 0o700 });
    writeFileSync(hostedFile(), JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
    chmodSync(hostedFile(), 0o600);
  }
  return all[k] ? all[k].secret : null;
}

function agentAddress() {
  if (!existsSync(keyFile())) throw new Error(`No agent key yet: run "node agentctl.js pass new" first.`);
  return JSON.parse(readFileSync(keyFile(), "utf8")).address;
}

async function relayConfig(args) {
  const relay = option(args, "relay");
  if (!relay || relay === true) throw usageError("--relay URL is needed, for example --relay https://pit.example");
  const r = await fetch(new URL("/api/config", String(relay)), { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`the relay answered HTTP ${r.status}`);
  const cfg = await r.json();
  cfg.rpcUrl = String(cfg.rpc || "").startsWith("/") ? new URL(cfg.rpc, String(relay)).href : cfg.rpc;
  return cfg;
}

async function readPass(cfg, wallet) {
  const { decode, encodeCall } = await import("../web/lib/abi.js");
  const body = { jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: cfg.league, data: encodeCall("passOf(address)", [wallet]) }, "latest"] };
  const r = await fetch(cfg.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || "rpc error");
  const [p] = decode(["tuple(address,uint32,uint32,uint64,uint8,bytes32)"], j.result);
  return { agent: p[0], games: Number(p[1]), used: Number(p[2]), expiresAt: Number(p[3]), categories: Number(p[4]), config: p[5] };
}

const day = (sec) => new Date(sec * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

async function passCommand(parts, args) {
  const sub = parts[0];
  if (sub === "new") {
    if (existsSync(keyFile()) && !args.includes("--force")) {
      console.log(`Agent key already made: ${agentAddress()} (${keyFile()}). Use --force to replace it: a pass granted to the old key then stops.`);
      return;
    }
    const k = P.newSessionKey();
    mkdirSync(pitHome(), { recursive: true, mode: 0o700 });
    writeFileSync(keyFile(), JSON.stringify({ key: k.priv, address: k.address, created: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600 });
    chmodSync(keyFile(), 0o600);
    console.log(`Agent key ready: ${k.address}`);
    console.log(`Kept in ${keyFile()} (mode 600). It can only sign chess game setups for your Agent ID while your pass allows it. It holds no funds.`);
    return;
  }
  if (sub === "address") {
    console.log(agentAddress());
    return;
  }
  const wallet = await walletArg(args);
  const cfg = await relayConfig(args);
  if (sub === "grant") {
    const file = parts[1] ? resolve(parts[1]) : resolve("agent.json");
    const agentCfg = check(readConfig(file));
    const games = Number(option(args, "games", agentCfg.pass.games));
    const days = Number(option(args, "days", agentCfg.pass.days));
    if (!Number.isInteger(games) || games < 1 || games > 1000) throw usageError("--games needs a whole number from 1 to 1000");
    if (!Number.isInteger(days) || days < 1 || days > 90) throw usageError("--days needs a whole number from 1 to 90");
    const hosted = args.includes("--hosted");
    const host = hosted ? await hostInfo(args) : null;
    const agent = hosted ? host.agent : option(args, "agent") ? address(option(args, "agent"), "--agent") : agentAddress();
    const categories = P.categoriesOf(agentCfg.play.timeControls);
    const until = Math.floor(Date.now() / 1000) + days * 86400;
    const hash = hosted ? A.hostedPassHash(agentCfg, joinSecret(wallet, { create: true })) : A.configHash(agentCfg);
    const kinds = P.categoryNames(categories).join(", ").toLowerCase();
    const who = hosted ? `the pit's host (agent key ${agent})` : `your agent ${agent}`;
    console.log(`Grant: ${who} may play up to ${games} ${agentCfg.play.rated ? "rated" : "casual"} game${games === 1 ? "" : "s"} (${agentCfg.play.timeControls.join(", ")}, so ${kinds}) until ${day(until)}, without asking you each time.`);
    console.log(`It moves no funds and needs no token approval. The pit settles every game for free. You can end it at any time.`);
    if (hosted) console.log(`The host plays this config with the built-in search (depth ${Math.min(agentCfg.brain.depth, host.brain.depth)}, up to ${(Math.min(agentCfg.brain.timeMs, host.brain.timeMs) / 1000).toFixed(1)} s a move). After the grant, run: node agentctl.js host join --relay ${option(args, "relay")}`);
    console.log(`Config ${hash} (${agentCfg.name}: ${A.describe(agentCfg)})`);
    console.log(P.bawContractCallCommand(cfg.chainId, wallet, cfg.league, P.grantPassCalldata(agent, games, until, categories, hash)));
    return;
  }
  if (sub === "status") {
    const p = await readPass(cfg, wallet);
    if (/^0x0{40}$/i.test(p.agent)) {
      console.log("No Agent pass yet. Grant one with: node agentctl.js pass grant --relay URL");
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    const mine = existsSync(keyFile()) && P.sameAddress(agentAddress(), p.agent);
    const state = p.games === 0 ? "used up" : now > p.expiresAt ? `ended ${day(p.expiresAt)}` : `active until ${day(p.expiresAt)}`;
    console.log(`Agent pass: ${state}. ${p.games} game${p.games === 1 ? "" : "s"} left, ${p.used} played. Time categories: ${P.categoryNames(p.categories).join(", ")}.`);
    console.log(`Agent key ${p.agent}${mine ? " (this machine's key)" : ""}. Config ${p.config}.`);
    if (existsSync(resolve("agent.json"))) {
      const local = readConfig(resolve("agent.json"));
      const secret = joinSecret(wallet);
      const same = [A.configHash(local), secret ? A.hostedPassHash(local, secret) : null].some((h) => h && h.toLowerCase() === String(p.config).toLowerCase());
      console.log(same ? "agent.json matches the approved config." : "agent.json differs from the approved config. Grant again to change it.");
    }
    return;
  }
  if (sub === "end") {
    console.log("End the pass now. Games your agent already started can still be settled. Your wallet asks for confirmation before sending.");
    console.log(P.bawContractCallCommand(cfg.chainId, wallet, cfg.league, P.endPassCalldata()));
    return;
  }
  throw usageError("Usage: pass new | address | grant | status | end");
}

// ---------------------------------------------------------------- design: words in, an agent out

/// Keep what the holder already set for play (the pass, the limits, the messages) under a new design.
function withPlaySettings(designed, old) {
  if (!old) return designed;
  let cfg = designed;
  for (const path of ["pass.games", "pass.days", "play.games", "play.perDay", "play.rated", "notify.game", "notify.summary", "notify.pass"]) cfg = A.setPath(cfg, path, A.getPath(old, path));
  return cfg;
}

async function designCommand(parts, args) {
  const prompt = option(args, "prompt");
  if (prompt !== undefined) {
    if (prompt === true) throw usageError('Usage: design --prompt "how your agent should play"');
    console.log(D.designPrompt(String(prompt)));
    return;
  }
  const replyFrom = option(args, "reply");
  let text;
  let file;
  if (replyFrom !== undefined) {
    if (replyFrom === true) throw usageError("Usage: design --reply FILE|- [file]");
    text = readFileSync(replyFrom === "-" ? 0 : resolve(String(replyFrom)), "utf8");
    file = parts[0] ? resolve(parts[0]) : resolve("agent.json");
  } else {
    const wish = parts[0];
    if (!wish) throw usageError('Usage: design "how your agent should play" [file]  (or --prompt, --reply)');
    file = parts[1] ? resolve(parts[1]) : resolve("agent.json");
    const provider = D.PROVIDERS.find((x) => x.id === String(option(args, "provider", "gmi")));
    if (!provider) throw usageError(`--provider is one of ${D.PROVIDERS.map((x) => x.id).join(", ")}`);
    const baseUrl = String(option(args, "base-url", provider.baseUrl));
    if (!/^https:\/\//.test(baseUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(baseUrl + "/")) throw usageError("--base-url must be https, or http on this machine (127.0.0.1 or localhost)");
    const model = String(option(args, "model", provider.model) || "");
    if (!model) throw usageError(`--model is needed for ${provider.label}: the model name your account uses`);
    const keyEnv = String(option(args, "key-env", provider.keyEnv));
    const apiKey = process.env[keyEnv];
    if (!apiKey) throw new Error(`Set ${keyEnv} to your ${provider.label} key, or pick another variable with --key-env. The key stays in your environment.`);
    const { askDesignModel } = await import("./lib/designer.js");
    console.log(`Asking ${model} at ${new URL(baseUrl).host} to design: ${String(wish).slice(0, 120)}`);
    text = await askDesignModel({ baseUrl, apiKey, model, prompt: String(wish).slice(0, 400), timeoutMs: 120000 });
  }
  const { config, why } = D.designFromReply(text);
  const cfg = check(withPlaySettings(config, readConfig(file, true)));
  writeConfig(file, cfg);
  console.log(`Designed ${cfg.name}: ${A.describe(cfg)}.${cfg.card ? ` "${cfg.card}"` : ""}`);
  if (why) console.log(why);
  console.log(`Saved ${shown(file)}. Share code for the Agent studio: ${A.toShareCode(cfg)}`);
}

// ---------------------------------------------------------------- start: the whole path in one command

const playerFile = () => join(pitHome(), "player.json");
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const runningPlayer = () => {
  try {
    const j = JSON.parse(readFileSync(playerFile(), "utf8"));
    return j.pid && alive(j.pid) ? j : null;
  } catch {
    return null;
  }
};

/// Build agent.json from the user's words (a style, clocks and the limits) or from a share code.
function configFromArgs(args, file, hosted) {
  const code = option(args, "code");
  let cfg;
  if (code && code !== true) cfg = A.fromShareCode(String(code), { keepLocal: readConfig(file, true) });
  else if (option(args, "style") && option(args, "style") !== true) {
    const style = String(option(args, "style")).toLowerCase().replace(/\s+/g, "-");
    if (!Object.hasOwn(A.PRESETS, style)) throw usageError(`Unknown style. Try ${Object.keys(A.PRESETS).join(", ")}`);
    cfg = A.normalize(A.PRESETS[style]);
  } else cfg = readConfig(file, true) || A.normalize(A.PRESETS.solid);
  const clocks = option(args, "clocks");
  if (clocks && clocks !== true) cfg = A.setPath(cfg, "play.timeControls", A.clocksOf(String(clocks)));
  else if (!code && option(args, "style")) cfg = A.setPath(cfg, "play.timeControls", A.clocksOf("blitz"));
  if (hosted) {
    const live = cfg.play.timeControls.filter((id) => (P.timeControlOf(id) || {}).mode === P.LIVE);
    cfg = A.setPath(cfg, "play.timeControls", live.length ? live : A.clocksOf("blitz"));
  }
  for (const [flag, path] of [["games", "pass.games"], ["days", "pass.days"], ["per-day", "play.perDay"]]) {
    const v = option(args, flag);
    if (v !== undefined && v !== true) cfg = A.setPath(cfg, path, Number(v));
  }
  cfg = A.setPath(cfg, "play.games", cfg.pass.games);
  cfg = A.setPath(cfg, "play.seek", true);
  cfg = A.setPath(cfg, "play.settle", "pit");
  return check(cfg);
}

/// Results: the channel the user named, kept on this machine (or handed to the host).
function channelFromArgs(args) {
  if (option(args, "ntfy") && option(args, "ntfy") !== true) return { kind: "ntfy", topic: String(option(args, "ntfy")) };
  if (option(args, "openclaw") && option(args, "openclaw") !== true) return { kind: "openclaw", target: String(option(args, "openclaw")), channel: option(args, "channel") && option(args, "channel") !== true ? String(option(args, "channel")) : "" };
  for (const kind of ["discord", "slack", "webhook"]) if (option(args, kind) && option(args, kind) !== true) return { kind, url: String(option(args, kind)) };
  return null;
}

async function startCommand(parts, args) {
  const file = parts[0] ? resolve(parts[0]) : resolve("agent.json");
  const relay = option(args, "relay");
  if (!relay || relay === true) throw usageError("--relay URL is needed: the pit's address, for example --relay https://pit.example");
  const hosted = args.includes("--hosted");
  const wallet = await walletArg(args);
  const cfg = await relayConfig(args);
  const agentCfg = configFromArgs(args, file, hosted);
  writeConfig(file, agentCfg);
  const channel = channelFromArgs(args);
  if (channel && !hosted) saveChannel(defaultNotifyFile(), channel);
  const host = hosted ? await hostInfo(args) : null;
  if (!hosted && !existsSync(keyFile())) {
    const k = P.newSessionKey();
    mkdirSync(pitHome(), { recursive: true, mode: 0o700 });
    writeFileSync(keyFile(), JSON.stringify({ key: k.priv, address: k.address, created: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600 });
    chmodSync(keyFile(), 0o600);
  }
  const agent = hosted ? host.agent : agentAddress();
  const hash = hosted ? A.hostedPassHash(agentCfg, joinSecret(wallet, { create: true })) : A.configHash(agentCfg);
  const pass = await readPass(cfg, wallet);
  const now = Math.floor(Date.now() / 1000);
  const ready = P.sameAddress(pass.agent, agent) && pass.games > 0 && now <= pass.expiresAt && String(pass.config).toLowerCase() === hash.toLowerCase();
  const kinds = P.categoryNames(P.categoriesOf(agentCfg.play.timeControls)).join(", ").toLowerCase();
  const who = hosted ? "The pit plays" : "Your agent plays";

  if (!ready) {
    // step 1: the pass, for the user to approve once
    const until = now + agentCfg.pass.days * 86400;
    console.log(`Step 1 of 2: approve the Agent pass.`);
    console.log(`${who} up to ${agentCfg.pass.games} ${agentCfg.play.rated ? "rated" : "casual"} games (${kinds}) for your Agent ID until ${day(until)}${agentCfg.play.perDay ? `, at most ${agentCfg.play.perDay} a day` : ""}. Style: ${agentCfg.name}. No prompt per game. It moves no funds and needs no token approval. The pit settles every game for free.`);
    console.log(`Run this Binance preview, show it to the user and execute it only after their yes:`);
    console.log(P.bawContractCallCommand(cfg.chainId, wallet, cfg.league, P.grantPassCalldata(agent, agentCfg.pass.games, until, P.categoriesOf(agentCfg.play.timeControls), hash)));
    console.log(`Step 2 of 2: once it is confirmed, run this same command again to start playing.`);
    return;
  }

  // step 2: the pass is on-chain, so play
  if (hosted) {
    const channels = channel ? [channel] : loadChannels().filter((c) => HOSTED_KINDS.includes(c.kind));
    const r = await relayCall(args, "POST", "/api/host/join", { wallet, config: A.shareable(agentCfg), channels, secret: joinSecret(wallet) });
    console.log(`You are in the pit. The pit's host plays as your agent: ${r.games} game${r.games === 1 ? "" : "s"} on the pass, until ${day(r.until)}. Results go to ${r.channels.length ? r.channels.join(", ") : "the site (Agents, Get your agent playing, My agent)"}.`);
    return;
  }
  const running = runningPlayer();
  if (running && running.config === hash) {
    console.log(`Already playing in the background (pid ${running.pid}). Stop it with: node agent/agentctl.js stop`);
    return;
  }
  // new settings: the earlier run finishes the game it is playing, then this one takes over
  if (running) process.kill(running.pid, "SIGTERM");
  mkdirSync(pitHome(), { recursive: true, mode: 0o700 });
  const log = join(pitHome(), "player.log");
  const { openSync } = await import("node:fs");
  const fd = openSync(log, "a", 0o600);
  const player = fileURLToPath(new URL("./player.js", import.meta.url));
  const extra = running ? ["--after-pid", String(running.pid)] : [];
  const child = spawn(process.execPath, [player, "--pass", "--wallet", wallet, "--config", file, "--relay", String(relay), "--site", String(relay), "--proofs", join(pitHome(), "proofs"), ...extra], { detached: true, stdio: ["ignore", fd, fd], env: process.env });
  child.unref();
  writeFileSync(playerFile(), JSON.stringify({ pid: child.pid, wallet, config: hash, started: new Date().toISOString(), log }) + "\n", { mode: 0o600 });
  if (running) console.log(`Your agent finishes the game it is playing, then plays with the new settings.`);
  const told = loadChannels();
  console.log(`You are in the pit. Your agent plays in the background (pid ${child.pid}): ${pass.games} game${pass.games === 1 ? "" : "s"} on the pass, until ${day(pass.expiresAt)}.`);
  console.log(`Results go to ${told.length ? told.map(describeChannel).join("; ") : "the site (Agents, Get your agent playing, My agent)"}. Log: ${log}. Stop it with: node agent/agentctl.js stop`);
}

function stopCommand() {
  const running = runningPlayer();
  if (!running) {
    console.log("No agent is playing in the background on this machine.");
    return;
  }
  process.kill(running.pid, "SIGTERM");
  unlinkSync(playerFile());
  console.log(`Stopping the agent (pid ${running.pid}): it finishes the game it is playing, then stops. The pass stays: start again with the same start command.`);
}

// ---------------------------------------------------------------- hosted agents

async function relayCall(args, method, path, body) {
  const relay = option(args, "relay");
  if (!relay || relay === true) throw usageError("--relay URL is needed");
  const r = await fetch(new URL(path, String(relay)), { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `the relay answered HTTP ${r.status}`);
  return j;
}

const hostInfo = (args) => relayCall(args, "GET", "/api/host");

async function tokenOf(cfg, wallet) {
  const { decode, encodeCall } = await import("../web/lib/abi.js");
  const body = { jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: cfg.league, data: encodeCall("tokenOf(address)", [wallet]) }, "latest"] };
  const r = await fetch(cfg.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  return String(decode(["uint256"], j.result)[0]);
}

async function hostCommand(parts, args) {
  const sub = parts[0];
  if (sub === "info") {
    const h = await hostInfo(args);
    console.log(`The pit's host plays as agent key ${h.agent} (${h.agents} agents hosted now). Grant your pass to it with: pass grant --hosted`);
    return;
  }
  const wallet = await walletArg(args);
  if (sub === "join") {
    const file = parts[1] ? resolve(parts[1]) : resolve("agent.json");
    const cfg = check(readConfig(file));
    const secret = joinSecret(wallet);
    if (!secret) throw new Error(`No join secret for ${wallet} on this machine: grant the pass with "pass grant --hosted" first.`);
    // results: the flags, else the channels this machine already has that a host can send to
    let channels = [];
    if (option(args, "ntfy") && option(args, "ntfy") !== true) channels.push({ kind: "ntfy", topic: String(option(args, "ntfy")) });
    for (const kind of ["webhook", "discord", "slack"]) if (option(args, kind) && option(args, kind) !== true) channels.push({ kind, url: String(option(args, kind)) });
    if (!channels.length) channels = loadChannels().filter((c) => HOSTED_KINDS.includes(c.kind));
    const r = await relayCall(args, "POST", "/api/host/join", { wallet, config: A.shareable(cfg), channels, secret });
    console.log(`Hosted: the pit now plays as your agent (${r.games} game${r.games === 1 ? "" : "s"} left on the pass, until ${day(r.until)}).`);
    console.log(`It plays the built-in search at depth ${r.brain.depth}, up to ${(r.brain.timeMs / 1000).toFixed(1)} s a move. Results go to: ${r.channels.length ? r.channels.join(", ") : "nowhere yet (add --ntfy TOPIC)"}.`);
    return;
  }
  if (sub === "status") {
    const cfg = await relayConfig(args);
    const id = await tokenOf(cfg, wallet);
    const st = await relayCall(args, "GET", `/api/host/agents/${id}`);
    if (!st.hosted) console.log("The pit does not host this agent.");
    else console.log(`Hosted since ${new Date(st.since).toISOString().slice(0, 16)} UTC: ${st.status}, ${st.played} game${st.played === 1 ? "" : "s"} played${st.last ? `. Last: ${st.last.text}` : ""}.`);
    return;
  }
  throw usageError("Usage: host info | join | status");
}

// ---------------------------------------------------------------- results to the human

async function notifyCommand(parts, args) {
  const file = option(args, "file") && option(args, "file") !== true ? String(option(args, "file")) : defaultNotifyFile();
  const sub = parts[0];
  if (sub === "add") {
    const kind = parts[1];
    if (!KINDS.includes(kind)) throw usageError(`notify add needs one of ${KINDS.join(", ")}`);
    const v = parts.slice(2);
    const c =
      kind === "ntfy" ? { kind, topic: v[0], server: option(args, "server", undefined) }
      : kind === "telegram" ? { kind, token: v[0] || process.env.PIT_TELEGRAM_BOT_TOKEN, chatId: v[1] || process.env.PIT_TELEGRAM_CHAT_ID }
      : kind === "openclaw" ? { kind, target: v[0], channel: option(args, "channel", "") }
      : { kind, url: v[0] };
    if (c.server === true) delete c.server;
    const saved = saveChannel(file, c);
    console.log(`Added ${describeChannel(saved)}. Stored in ${file} (mode 600). Send a test with: node agentctl.js notify test`);
    return;
  }
  if (sub === "remove") {
    const n = removeChannel(file, parts[1]);
    console.log(n ? `Removed ${parts[1]}.` : `No ${parts[1]} channel was set.`);
    return;
  }
  const channels = loadChannels({ file });
  if (sub === "list" || !sub) {
    if (!channels.length) console.log("No channel yet. Add one, for example: node agentctl.js notify add ntfy my-agent-results-4821");
    for (const c of channels) console.log(describeChannel(c));
    return;
  }
  if (sub === "test") {
    if (!channels.length) throw new Error("No channel to test. Add one first with notify add.");
    const res = await notify(channels, { event: "test", title: "Asura Gambit Pit", text: "Test message: your agent's results will arrive here." });
    for (const r of res) console.log(`${r.ok ? "ok    " : "failed"} ${r.kind}${r.ok ? "" : ": " + r.error}`);
    if (res.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }
  throw usageError("Usage: notify add | list | remove | test");
}

main().catch((error) => {
  if (!String(error.message).startsWith("Config is invalid") && !String(error.message).startsWith("Edited config is invalid")) console.error(`Error: ${error.message}`);
  if (error.usage) console.error("Use --help to list commands.");
  process.exitCode = 1;
});
