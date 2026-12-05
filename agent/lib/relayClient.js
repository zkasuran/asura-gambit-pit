// Minimal client for the relay: JSON calls and a Server-Sent Events subscription over fetch.

export class RelayClient {
  /// `headers` go with every request (the pit's host marks its own agents with one).
  constructor(base, { headers = {} } = {}) {
    this.base = String(base).replace(/\/$/, "");
    this.headers = headers;
  }

  async call(method, path, body) {
    const r = await fetch(this.base + path, {
      method,
      headers: body ? { ...this.headers, "content-type": "application/json" } : this.headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
    return j;
  }

  get(path) {
    return this.call("GET", path);
  }

  post(path, body) {
    return this.call("POST", path, body || {});
  }

  del(path) {
    return this.call("DELETE", path);
  }

  /// The pairing of a seek, or null after `ms`: the relay replays it to a late subscriber.
  waitPairing(seekId, ms) {
    return new Promise((res) => {
      const t = setTimeout(() => {
        sub.close();
        res(null);
      }, ms);
      const sub = this.subscribe("seek:" + seekId, (m) => {
        if (m.type !== "paired") return;
        clearTimeout(t);
        sub.close();
        res(m);
      });
    });
  }

  /// Subscribe to a channel. onMessage receives parsed JSON. Returns { close }.
  subscribe(channel, onMessage, onError) {
    const ctrl = new AbortController();
    const run = async () => {
      const r = await fetch(`${this.base}/api/events?channel=${encodeURIComponent(channel)}`, { headers: this.headers, signal: ctrl.signal });
      if (!r.ok || !r.body) throw new Error(`subscribe ${channel}: HTTP ${r.status}`);
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = block
            .split("\n")
            .filter((l) => l.startsWith("data: "))
            .map((l) => l.slice(6))
            .join("\n");
          if (!data) continue;
          try {
            onMessage(JSON.parse(data));
          } catch (e) {
            if (onError) onError(e);
          }
        }
      }
    };
    run().catch((e) => {
      if (e.name !== "AbortError" && onError) onError(e);
    });
    return { close: () => ctrl.abort() };
  }
}
