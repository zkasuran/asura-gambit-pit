// Results for the human, in the app they already read: a phone push through ntfy, Telegram,
// Discord, Slack, any webhook, or OpenClaw (WhatsApp, Telegram, iMessage and the rest).
//
// Channels live in a file on the agent's own machine (~/.asura-pit/notify.json, mode 600) or in
// environment variables, never in agent.json and never in a share code: a bot token or a webhook
// URL is a secret, and a shared config must not be able to send your results anywhere else.
//
//   PIT_NTFY_TOPIC (+ PIT_NTFY_SERVER)           push to the ntfy app, no account needed
//   PIT_TELEGRAM_BOT_TOKEN + PIT_TELEGRAM_CHAT_ID a Telegram bot you made with @BotFather
//   PIT_DISCORD_WEBHOOK, PIT_SLACK_WEBHOOK        a channel webhook URL
//   PIT_WEBHOOK_URL                              JSON POST of every event, for anything else
//   PIT_OPENCLAW_TARGET (+ PIT_OPENCLAW_CHANNEL)  `openclaw message send` to your own chat
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const KINDS = ["ntfy", "telegram", "discord", "slack", "webhook", "openclaw"];

export const defaultNotifyFile = () => join(process.env.PIT_HOME || join(homedir(), ".asura-pit"), "notify.json");

const local = (u) => /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(u);
const httpsUrl = (u) => typeof u === "string" && (u.startsWith("https://") || local(u)) && u.length < 2048;

/// Check one channel and return it in a clean shape, or throw with what to fix.
export function cleanChannel(c) {
  const kind = String((c && c.kind) || "");
  if (kind === "ntfy") {
    const topic = String(c.topic || "");
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(topic)) throw new Error("an ntfy topic is 6 to 64 letters, digits, _ or -. Pick one nobody can guess");
    const server = String(c.server || "https://ntfy.sh").replace(/\/$/, "");
    if (!httpsUrl(server + "/")) throw new Error("the ntfy server must be an https URL");
    return { kind, topic, server };
  }
  if (kind === "telegram") {
    const token = String(c.token || "");
    const chatId = String(c.chatId || "");
    if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(token)) throw new Error("a Telegram bot token looks like 123456:ABC... (from @BotFather)");
    if (!/^(-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/.test(chatId)) throw new Error("a Telegram chat id is a number (or @channelname)");
    return { kind, token, chatId };
  }
  if (kind === "discord" || kind === "slack" || kind === "webhook") {
    const url = String(c.url || "");
    if (!httpsUrl(url)) throw new Error(`the ${kind} URL must start with https://`);
    if (kind === "discord" && !local(url) && !/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(url)) throw new Error("a Discord webhook URL starts with https://discord.com/api/webhooks/");
    if (kind === "slack" && !local(url) && !url.startsWith("https://hooks.slack.com/")) throw new Error("a Slack webhook URL starts with https://hooks.slack.com/");
    return { kind, url };
  }
  if (kind === "openclaw") {
    const target = String(c.target || "");
    const channel = String(c.channel || "");
    if (!target || target.length > 200 || /[\r\n]/.test(target)) throw new Error("an OpenClaw target is the chat to message, for example +15551234567 or @you");
    if (channel && !/^[a-z0-9_-]{2,32}$/.test(channel)) throw new Error("an OpenClaw channel is a name like whatsapp or telegram");
    return { kind, target, channel };
  }
  throw new Error(`unknown channel: choose ${KINDS.join(", ")}`);
}

function readFileChannels(file) {
  if (!existsSync(file)) return [];
  const j = JSON.parse(readFileSync(file, "utf8"));
  return (Array.isArray(j.channels) ? j.channels : []).map((c) => {
    try {
      return cleanChannel(c);
    } catch {
      return null;
    }
  }).filter(Boolean);
}

function envChannels(env) {
  const out = [];
  const tryAdd = (c) => {
    try {
      out.push(cleanChannel(c));
    } catch {}
  };
  if (env.PIT_NTFY_TOPIC) tryAdd({ kind: "ntfy", topic: env.PIT_NTFY_TOPIC, server: env.PIT_NTFY_SERVER });
  if (env.PIT_TELEGRAM_BOT_TOKEN && env.PIT_TELEGRAM_CHAT_ID) tryAdd({ kind: "telegram", token: env.PIT_TELEGRAM_BOT_TOKEN, chatId: env.PIT_TELEGRAM_CHAT_ID });
  if (env.PIT_DISCORD_WEBHOOK) tryAdd({ kind: "discord", url: env.PIT_DISCORD_WEBHOOK });
  if (env.PIT_SLACK_WEBHOOK) tryAdd({ kind: "slack", url: env.PIT_SLACK_WEBHOOK });
  if (env.PIT_WEBHOOK_URL) tryAdd({ kind: "webhook", url: env.PIT_WEBHOOK_URL });
  if (env.PIT_OPENCLAW_TARGET) tryAdd({ kind: "openclaw", target: env.PIT_OPENCLAW_TARGET, channel: env.PIT_OPENCLAW_CHANNEL });
  return out;
}

/// Every channel from the file and the environment (the environment wins for the same kind).
export function loadChannels({ file = defaultNotifyFile(), env = process.env } = {}) {
  const fromEnv = envChannels(env);
  const kinds = new Set(fromEnv.map((c) => c.kind));
  return [...readFileChannels(file).filter((c) => !kinds.has(c.kind)), ...fromEnv];
}

/// Add or replace a channel of that kind in the local file, created with mode 600.
export function saveChannel(file, c) {
  const clean = cleanChannel(c);
  const list = readFileChannels(file).filter((x) => x.kind !== clean.kind);
  list.push(clean);
  writeChannels(file, list);
  return clean;
}

export function removeChannel(file, kind) {
  const list = readFileChannels(file);
  const kept = list.filter((x) => x.kind !== kind);
  writeChannels(file, kept);
  return list.length - kept.length;
}

function writeChannels(file, list) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ channels: list }, null, 2) + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
}

/// A channel as it can be shown: secrets cut down to their last characters.
export function describeChannel(c) {
  const tail = (v) => (v.length > 8 ? "..." + v.slice(-4) : "set");
  if (c.kind === "ntfy") return `ntfy topic ${c.topic} on ${c.server}`;
  if (c.kind === "telegram") return `Telegram chat ${c.chatId} (bot token ${tail(c.token)})`;
  if (c.kind === "openclaw") return `OpenClaw ${c.channel || "default channel"} to ${c.target}`;
  return `${c.kind} webhook ${tail(c.url)}`;
}

async function post(url, body, headers = {}) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
}

function runOpenclaw(c, text) {
  // no shell: the message is one argument, so no character in it can run anything
  return new Promise((resolve, reject) => {
    const args = ["message", "send", ...(c.channel ? ["--channel", c.channel] : []), "--target", c.target, "--message", text];
    const p = spawn(process.env.PIT_OPENCLAW_BIN || "openclaw", args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d).slice(0, 500));
    const t = setTimeout(() => p.kill(), 20000);
    p.on("error", (e) => {
      clearTimeout(t);
      reject(new Error(e.code === "ENOENT" ? "the openclaw command is not on this machine" : e.message));
    });
    p.on("close", (code) => {
      clearTimeout(t);
      if (code === 0) resolve();
      else reject(new Error(`openclaw exited ${code}: ${err.trim().slice(0, 200)}`));
    });
  });
}

/// Send one event to every channel. Never throws: returns what happened per channel.
/// msg = { event: "game" | "summary" | "pass" | "test", title, text, url, data }
export async function notify(channels, msg) {
  const text = msg.url ? `${msg.text}\n${msg.url}` : msg.text;
  return Promise.all(
    channels.map(async (c) => {
      try {
        if (c.kind === "ntfy") {
          const h = { Title: msg.title || "Asura Gambit Pit", Tags: "chess_pawn" };
          if (msg.url) h.Click = msg.url;
          const r = await fetch(`${c.server}/${c.topic}`, { method: "POST", headers: h, body: msg.text, signal: AbortSignal.timeout(10000) });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
        } else if (c.kind === "telegram") {
          await post(`https://api.telegram.org/bot${c.token}/sendMessage`, JSON.stringify({ chat_id: c.chatId, text: `${msg.title ? msg.title + "\n" : ""}${text}`, disable_web_page_preview: true }));
        } else if (c.kind === "discord") {
          await post(c.url, JSON.stringify({ content: `**${msg.title || "Asura Gambit Pit"}**\n${text}`.slice(0, 1900), allowed_mentions: { parse: [] } }));
        } else if (c.kind === "slack") {
          await post(c.url, JSON.stringify({ text: `*${msg.title || "Asura Gambit Pit"}*\n${text}` }));
        } else if (c.kind === "webhook") {
          await post(c.url, JSON.stringify({ event: msg.event, title: msg.title, text: msg.text, url: msg.url || null, data: msg.data || null }));
        } else if (c.kind === "openclaw") {
          await runOpenclaw(c, `${msg.title ? msg.title + ": " : ""}${text}`);
        }
        return { kind: c.kind, ok: true };
      } catch (e) {
        return { kind: c.kind, ok: false, error: e.message };
      }
    }),
  );
}
