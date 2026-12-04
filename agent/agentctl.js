#!/usr/bin/env node
// The friendly command-line editor for the same agent.json and agp1 share codes as the studio.
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import * as A from "../web/lib/agentconfig.js";
import * as P from "../web/lib/protocol.js";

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
      cfg = A.fromShareCode(source);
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

main().catch((error) => {
  if (!String(error.message).startsWith("Config is invalid") && !String(error.message).startsWith("Edited config is invalid")) console.error(`Error: ${error.message}`);
  if (error.usage) console.error("Use --help to list commands.");
  process.exitCode = 1;
});
