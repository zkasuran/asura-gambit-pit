// Results for the human: channel checks, secrets kept out of what is shown, and the pit's host
// sending only to public https endpoints.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOSTED_KINDS, cleanChannel, describeChannel, guardedPost, isPublicAddress, loadChannels, notify, publicLookup, removeChannel, saveChannel } from "../lib/notify.js";

const TOKEN = "123456789:AAH" + "x".repeat(32);

test("each channel kind is checked and comes back in a clean shape", () => {
  assert.deepEqual(cleanChannel({ kind: "ntfy", topic: "asura-k7q2m9x4" }), { kind: "ntfy", topic: "asura-k7q2m9x4", server: "https://ntfy.sh" });
  assert.throws(() => cleanChannel({ kind: "ntfy", topic: "abc" }), /6 to 64/);
  assert.equal(cleanChannel({ kind: "telegram", token: TOKEN, chatId: "-100123" }).chatId, "-100123");
  assert.throws(() => cleanChannel({ kind: "telegram", token: "nope", chatId: "1" }), /BotFather/);
  assert.equal(cleanChannel({ kind: "discord", url: "https://discord.com/api/webhooks/1/abc" }).kind, "discord");
  assert.throws(() => cleanChannel({ kind: "discord", url: "https://example.com/hook" }), /discord\.com/);
  assert.throws(() => cleanChannel({ kind: "slack", url: "https://example.com/hook" }), /hooks\.slack\.com/);
  assert.throws(() => cleanChannel({ kind: "webhook", url: "http://example.com/hook" }), /https/);
  assert.equal(cleanChannel({ kind: "openclaw", target: "+15551234567", channel: "whatsapp" }).channel, "whatsapp");
  assert.throws(() => cleanChannel({ kind: "openclaw", target: "a\nb" }), /target/);
  assert.throws(() => cleanChannel({ kind: "sms" }), /unknown channel/);
});

test("an agent on its own machine may send to its own local endpoint", () => {
  assert.equal(cleanChannel({ kind: "webhook", url: "http://127.0.0.1:9000/hook" }).url, "http://127.0.0.1:9000/hook");
});

test("the pit's host takes public https endpoints only, and no kind that needs a bot token", () => {
  const hosted = { hosted: true };
  assert.deepEqual(HOSTED_KINDS, ["ntfy", "discord", "slack", "webhook"]);
  assert.throws(() => cleanChannel({ kind: "telegram", token: TOKEN, chatId: "1" }, hosted), /reports to/);
  assert.throws(() => cleanChannel({ kind: "openclaw", target: "@me" }, hosted), /reports to/);
  for (const url of ["http://127.0.0.1:9000/hook", "https://127.0.0.1/hook", "https://localhost/hook", "https://10.0.0.8/x", "https://169.254.169.254/latest", "https://[::1]/x", "https://[fd00::1]/x", "https://printer.local/x", "https://intranet/x", "https://192.168.1.2/x", "https://100.64.0.1/x"]) {
    assert.throws(() => cleanChannel({ kind: "webhook", url }, hosted), /public https/, url);
  }
  assert.throws(() => cleanChannel({ kind: "ntfy", topic: "asura-k7q2m9x4", server: "https://10.1.1.1" }, hosted), /public https/);
  assert.equal(cleanChannel({ kind: "webhook", url: "https://hooks.example.com/pit" }, hosted).url, "https://hooks.example.com/pit");
  assert.equal(cleanChannel({ kind: "discord", url: "https://discord.com/api/webhooks/1/abc" }, hosted).kind, "discord");
});

test("public and private addresses are told apart, IPv4-mapped IPv6 included", () => {
  for (const a of ["1.1.1.1", "8.8.8.8", "104.16.1.1", "2606:4700:4700::1111"]) assert.ok(isPublicAddress(a), a);
  for (const a of ["127.0.0.1", "10.2.3.4", "172.20.0.1", "192.168.0.10", "169.254.169.254", "100.100.1.1", "0.0.0.0", "::1", "::", "fe80::1", "fd12::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "224.0.0.1", "not an ip"]) assert.ok(!isPublicAddress(a), a);
});

test("the host's lookup refuses a name that resolves to a private address, inside the connection", async () => {
  const err = await new Promise((r) => publicLookup("localhost", {}, (e) => r(e)));
  assert.equal(err && err.code, "EPRIVATE");
  const all = await new Promise((r) => publicLookup("localhost", { all: true }, (e) => r(e)));
  assert.equal(all && all.code, "EPRIVATE");
  // a real listener on 127.0.0.1 never receives the request
  let hits = 0;
  const srv = createServer((req, res) => {
    hits += 1;
    res.end("ok");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  await assert.rejects(guardedPost(`https://127.0.0.1:${port}/x`, "{}"), /private/);
  await assert.rejects(guardedPost(`https://localhost:${port}/x`, "{}"), /private/);
  await assert.rejects(guardedPost(`http://example.com/x`, "{}"), /https only/);
  srv.close();
  assert.equal(hits, 0);
});

test("a hosted send skips kinds the host never sends to and still never throws", async () => {
  const out = await notify([{ kind: "openclaw", target: "@me" }, { kind: "webhook", url: "https://127.0.0.1:1/x" }], { event: "test", title: "t", text: "x" }, { publicOnly: true });
  assert.deepEqual(out.map((x) => x.ok), [false, false]);
  assert.match(out[0].error, /hosted/);
  assert.match(out[1].error, /private/);
});

test("channels are kept in a mode 600 file, shown without their secrets, and the environment wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "agp-notify-"));
  const file = join(dir, "notify.json");
  saveChannel(file, { kind: "telegram", token: TOKEN, chatId: "42" });
  saveChannel(file, { kind: "ntfy", topic: "asura-k7q2m9x4" });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const list = loadChannels({ file, env: { PIT_NTFY_TOPIC: "asura-from-env1" } });
  assert.deepEqual(list.map((c) => c.kind).sort(), ["ntfy", "telegram"]);
  assert.equal(list.find((c) => c.kind === "ntfy").topic, "asura-from-env1");
  const shown = describeChannel(list.find((c) => c.kind === "telegram"));
  assert.ok(!shown.includes(TOKEN) && shown.endsWith("xxxx)"), shown);
  assert.equal(removeChannel(file, "telegram"), 1);
  assert.deepEqual(loadChannels({ file, env: {} }).map((c) => c.kind), ["ntfy"]);
});
