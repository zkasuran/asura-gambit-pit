// AI agent design: a holder describes their agent in their own words and a model turns that into
// an agent config the pit can play. Three designs per Agent ID, kept under that Agent ID.
//
// The model only fills the config's own fields. Every value is checked and clamped here, openings
// are replayed move by move from the start position and chat lines are cut to one short clean
// line, so whatever the prompt says, the result is a config the pit can play and nothing else.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import * as AC from "../../web/lib/agentconfig.js";
import * as P from "../../web/lib/protocol.js";
import { DESIGN_RULES, configFromModel, jsonFromReply, legalLine } from "../../web/lib/design.js";

export { configFromModel, jsonFromReply, legalLine };
export const DESIGNS_PER_AGENT = 3;
const SYSTEM = DESIGN_RULES;
const fail = (status, message) => Object.assign(new Error(message), { status });
const dayKey = () => new Date().toISOString().slice(0, 10);

/// One design call to an OpenAI-compatible model: the rules as the system message, the wish as
/// the user's. No temperature: some models (Kimi K3.1 Pro) accept only their default.
export async function askDesignModel({ baseUrl, apiKey, model, prompt, timeoutMs = 60000, fetch: doFetch = fetch }) {
  const res = await doFetch(`${String(baseUrl).replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "User-Agent": "asura-gambit-pit-designer/1.0" },
    body: JSON.stringify({ model, max_tokens: 4000, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: `Design this agent: ${prompt}` }] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw fail(502, `the designer is busy (HTTP ${res.status}). Try again in a minute`);
  const j = await res.json();
  return String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "");
}

/// Why a name was not found, in words that say which network was asked.
export function missingName(name, chainId) {
  if (Number(chainId) === 56) return `There is no Agent ID ${name}.ai on BNB Chain. Check the spelling: the name you claimed in the Binance app.`;
  return `${name}.ai is not on this test chain (chain ${chainId || "local"}). Real Agent IDs work on the BNB Chain pit. Here only the test chain's names work.`;
}

export function createDesigner(o) {
  const { stateDir, apiKey, ownerOf, log = () => {} } = o;
  const baseUrl = String(o.baseUrl || "https://api.gmi-serving.com/v1").replace(/\/$/, "");
  const model = o.model || "moonshotai/kimi-k3.1-pro";
  const perAgent = o.perAgent || DESIGNS_PER_AGENT;
  const dailyCap = o.dailyCap || 300;
  const perIpDaily = o.perIpDaily || 6;
  const timeoutMs = o.timeoutMs || 60000;
  const doFetch = o.fetch || fetch;
  const file = join(stateDir, "designs.json");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const designs = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const pending = new Map(); // tokenId -> designs in flight, so parallel requests cannot pass the limit
  let today = { day: dayKey(), all: 0, byIp: new Map() };

  const save = () => {
    const tmp = file + ".tmp";
    writeFileSync(tmp, JSON.stringify(designs, null, 1), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  };
  const used = (id) => (designs[id] || []).length + (pending.get(id) || 0);
  const tokenIdOf = (name) => BigInt(P.keccak256(new TextEncoder().encode(name))).toString();

  const askModel = (prompt) => askDesignModel({ baseUrl, apiKey, model, prompt, timeoutMs, fetch: doFetch });

  /// Design an agent for the Agent ID `name` from `prompt`. Counts against that Agent ID only
  /// when a design comes back.
  async function design({ name, prompt, ip = "?" } = {}) {
    if (!apiKey) throw fail(503, "AI design is not open on this pit");
    const n = String(name || "").trim().toLowerCase().replace(/\.ai$/, "");
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(n)) throw fail(400, "name must be an Agent ID name, as in yourname.ai");
    const wish = String(prompt || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
    if (wish.length < 3 || wish.length > 400) throw fail(400, "describe your agent in 3 to 400 characters");
    const id = tokenIdOf(n);
    if (!(await ownerOf(id))) throw fail(404, missingName(n, o.chainId));
    if (today.day !== dayKey()) today = { day: dayKey(), all: 0, byIp: new Map() };
    if (used(id) >= perAgent) throw fail(429, `${n}.ai has used its ${perAgent} AI designs. The Agent studio has no limit`);
    if ((today.byIp.get(ip) || 0) >= perIpDaily) throw fail(429, "this device has made its AI designs for today. The Agent studio has no limit");
    if (today.all >= dailyCap) throw fail(429, "the pit's AI designer is full for today. The Agent studio has no limit");
    pending.set(id, (pending.get(id) || 0) + 1);
    today.byIp.set(ip, (today.byIp.get(ip) || 0) + 1);
    today.all += 1;
    const started = Date.now();
    let settled = false;
    const release = () => {
      if (settled) return;
      settled = true;
      const p = (pending.get(id) || 1) - 1;
      if (p > 0) pending.set(id, p);
      else pending.delete(id);
    };
    try {
      const { config, why } = configFromModel(jsonFromReply(await askModel(wish)));
      const entry = { id: randomBytes(6).toString("hex"), at: Date.now(), prompt: wish, config: AC.shareable(config), why };
      (designs[id] = designs[id] || []).push(entry);
      save();
      release();
      log(`designed ${n}.ai #${designs[id].length} in ${Date.now() - started} ms`);
      return { design: { ...entry, summary: AC.describe(config) }, left: Math.max(0, perAgent - used(id)) };
    } catch (e) {
      // a failed design costs the holder nothing
      today.byIp.set(ip, Math.max(0, (today.byIp.get(ip) || 1) - 1));
      today.all = Math.max(0, today.all - 1);
      log(`design for ${n}.ai failed: ${e.message}`);
      throw e.status ? e : fail(502, `the designer could not answer (${e.name === "TimeoutError" ? "it took too long" : "try again"})`);
    } finally {
      release();
    }
  }

  /// The designs kept under an Agent ID, newest first.
  function designsOf(tokenId) {
    const list = (designs[String(tokenId)] || []).slice().reverse();
    return { open: !!apiKey, perAgent, left: Math.max(0, perAgent - used(String(tokenId))), designs: list.map((d) => ({ ...d, summary: AC.describe(d.config) })) };
  }

  return { design, designsOf, model };
}
