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
import { lookup as dnsLookup } from "node:dns";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const KINDS = ["ntfy", "telegram", "discord", "slack", "webhook", "openclaw"];
/// What the pit's host sends to: nothing that needs a bot token or a program on its machine.
export const HOSTED_KINDS = ["ntfy", "discord", "slack", "webhook"];

export const defaultNotifyFile = () => join(process.env.PIT_HOME || join(homedir(), ".asura-pit"), "notify.json");

const local = (u) => /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(u);

// Addresses a hosted agent never sends to: loopback, private networks, link-local (cloud metadata),
// carrier NAT, documentation, multicast and reserved ranges. IPv4 rules also cover IPv4-mapped IPv6.
const PRIVATE = new BlockList();
for (const [a, n] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]]) PRIVATE.addSubnet(a, n, "ipv4");
for (const [a, n] of [["::", 127], ["64:ff9b::", 96], ["100::", 64], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]]) PRIVATE.addSubnet(a, n, "ipv6");

/// True for an IP address on the public internet.
export function isPublicAddress(address) {
  const family = isIP(String(address || ""));
  if (!family) return false;
  return !PRIVATE.check(address, family === 4 ? "ipv4" : "ipv6");
}

const hostOf = (u) => new URL(u).hostname.replace(/^\[|\]$/g, "");

/// DNS lookup that refuses an answer with any private address. It runs inside the connection, so
/// the address that was checked is the one connected to.
export function publicLookup(hostname, options, callback) {
  const cb = typeof options === "function" ? options : callback;
  const opts = typeof options === "function" ? {} : options || {};
  dnsLookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return cb(err);
    if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address))) {
      return cb(Object.assign(new Error(`${hostname} resolves to a private address`), { code: "EPRIVATE" }));
    }
    if (opts.all) return cb(null, addresses);
    cb(null, addresses[0].address, addresses[0].family);
  });
}

const httpsUrl = (u, hosted) => {
  if (typeof u !== "string" || u.length >= 2048) return false;
  if (!hosted) return u.startsWith("https://") || local(u);
  if (!u.startsWith("https://")) return false;
  let host;
  try {
    host = hostOf(u);
  } catch {
    return false;
  }
  if (isIP(host)) return isPublicAddress(host);
  return host.includes(".") && !/(^|\.)(localhost|local|internal|home|lan)$/i.test(host);
};

/// Check one channel and return it in a clean shape, or throw with what to fix. `hosted` is for
/// the pit's host: public https endpoints only, and no channel kind that needs a bot token.
export function cleanChannel(c, { hosted = false } = {}) {
  const kind = String((c && c.kind) || "");
  if (hosted && !HOSTED_KINDS.includes(kind)) throw new Error(`a hosted agent reports to ${HOSTED_KINDS.join(", ")}`);
  if (kind === "ntfy") {
    const topic = String(c.topic || "");
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(topic)) throw new Error("an ntfy topic is 6 to 64 letters, digits, _ or -. Pick one nobody can guess");
    const server = String(c.server || "https://ntfy.sh").replace(/\/$/, "");
    if (!httpsUrl(server + "/", hosted)) throw new Error(hosted ? "the ntfy server must be a public https URL" : "the ntfy server must be an https URL");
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
    if (!httpsUrl(url, hosted)) throw new Error(hosted ? `the ${kind} URL must be a public https URL` : `the ${kind} URL must start with https://`);
    const own = !hosted && local(url);
    if (kind === "discord" && !own && !/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(url)) throw new Error("a Discord webhook URL starts with https://discord.com/api/webhooks/");
    if (kind === "slack" && !own && !url.startsWith("https://hooks.slack.com/")) throw new Error("a Slack webhook URL starts with https://hooks.slack.com/");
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

/// POST to a public https endpoint only: the host name must resolve to public addresses, an IP
/// literal must be public and a redirect counts as a failure (it could point anywhere).
export function guardedPost(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return reject(new Error("not a URL"));
    }
    if (u.protocol !== "https:") return reject(new Error("https only"));
    const host = hostOf(url);
    if (isIP(host) && !isPublicAddress(host)) return reject(Object.assign(new Error(`${host} is a private address`), { code: "EPRIVATE" }));
    const req = httpsRequest(u, { method: "POST", headers: { ...headers, "content-length": Buffer.byteLength(body) }, lookup: publicLookup, timeout: 10000 }, (res) => {
      res.resume();
      res.on("end", () => (res.statusCode >= 200 && res.statusCode < 300 ? resolve() : reject(new Error(`HTTP ${res.statusCode}`))));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

async function send(url, body, headers, publicOnly) {
  if (publicOnly) return guardedPost(url, body, headers);
  const r = await fetch(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
}

const post = (url, body, publicOnly) => send(url, body, { "content-type": "application/json" }, publicOnly);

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
/// `publicOnly` (the pit's host) sends to public https endpoints only and never runs a program.
export async function notify(channels, msg, { publicOnly = false } = {}) {
  const text = msg.url ? `${msg.text}\n${msg.url}` : msg.text;
  return Promise.all(
    channels.map(async (c) => {
      try {
        if (publicOnly && !HOSTED_KINDS.includes(c.kind)) throw new Error("not sent by a hosted agent");
        if (c.kind === "ntfy") {
          // ntfy reads the title from a header: keep it to printable ASCII
          const h = { Title: String(msg.title || "Asura Gambit Pit").replace(/[^\x20-\x7e]/g, "").slice(0, 200), Tags: "chess_pawn" };
          if (msg.url) h.Click = msg.url;
          await send(`${c.server}/${c.topic}`, msg.text, h, publicOnly);
        } else if (c.kind === "telegram") {
          await post(`https://api.telegram.org/bot${c.token}/sendMessage`, JSON.stringify({ chat_id: c.chatId, text: `${msg.title ? msg.title + "\n" : ""}${text}`, disable_web_page_preview: true }), publicOnly);
        } else if (c.kind === "discord") {
          await post(c.url, JSON.stringify({ content: `**${msg.title || "Asura Gambit Pit"}**\n${text}`.slice(0, 1900), allowed_mentions: { parse: [] } }), publicOnly);
        } else if (c.kind === "slack") {
          await post(c.url, JSON.stringify({ text: `*${msg.title || "Asura Gambit Pit"}*\n${text}` }), publicOnly);
        } else if (c.kind === "webhook") {
          await post(c.url, JSON.stringify({ event: msg.event, title: msg.title, text: msg.text, url: msg.url || null, data: msg.data || null }), publicOnly);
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
