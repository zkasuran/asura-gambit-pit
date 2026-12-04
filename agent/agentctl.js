#!/usr/bin/env node
// The friendly command-line editor for the same agent.json and agp1 share codes as the studio.
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, chmodSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import * as A from "../web/lib/agentconfig.js";
import * as P from "../web/lib/protocol.js";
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

Agent pass: your agent plays up to N games for your Agent ID without asking you each time.
node agent/agentctl.js pass new [--force]                 make this agent's key (kept in ~/.asura-pit, mode 600)
node agent/agentctl.js pass address                       the agent key's address
node agent/agentctl.js pass grant [file] --wallet ADDR --relay URL [--games N] [--days D] [--agent ADDR]
node agent/agentctl.js pass status --wallet ADDR --relay URL
node agent/agentctl.js pass end --wallet ADDR --relay URL

Hosted agent: the pit plays for you when your own agent cannot stay online.
node agent/agentctl.js pass grant [file] --wallet ADDR --relay URL --hosted   grant the pass to the pit's host
node agent/agentctl.js host join [file] --wallet ADDR --relay URL [--ntfy TOPIC] [--webhook|--discord|--slack URL]
node agent/agentctl.js host status --wallet ADDR --relay URL

Results to your phone or chat (kept in ~/.asura-pit/notify.json, mode 600, never in agent.json):
node agent/agentctl.js notify add ntfy TOPIC [--server URL]
node agent/agentctl.js notify add telegram BOT_TOKEN CHAT_ID
node agent/agentctl.js notify add discord|slack|webhook URL
node agent/agentctl.js notify add openclaw TARGET [--channel whatsapp]
node agent/agentctl.js notify list | remove KIND | test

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
  if (value === undefined || value.startsWith("--")) return true;
  return value;
}

function positional(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json" || arg === "--force") continue;
    if (arg.startsWith("--")) {
      i++;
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
    const wallet = address(option(args, "wallet"), "--wallet");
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
  const wallet = address(option(args, "wallet"), "--wallet");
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
    if (hosted) console.log(`The host plays this config with the built-in search (depth ${Math.min(agentCfg.brain.depth, host.brain.depth)}, up to ${(Math.min(agentCfg.brain.timeMs, host.brain.timeMs) / 1000).toFixed(1)} s a move). After the grant, run: node agentctl.js host join --wallet ${wallet} --relay ${option(args, "relay")}`);
    console.log(`Config ${hash} (${agentCfg.name}: ${A.describe(agentCfg)})`);
    console.log(P.bawContractCallCommand(cfg.chainId, wallet, cfg.league, P.grantPassCalldata(agent, games, until, categories, hash)));
    return;
  }
  if (sub === "status") {
    const p = await readPass(cfg, wallet);
    if (/^0x0{40}$/i.test(p.agent)) {
      console.log("No Agent pass yet. Grant one with: node agentctl.js pass grant --wallet ADDR --relay URL");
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
  const wallet = address(option(args, "wallet"), "--wallet");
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
