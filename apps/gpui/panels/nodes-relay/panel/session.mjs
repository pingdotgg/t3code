// One Relay lives for one mounted desktop panel. Only status and a redacted receipt leave it via MCP.
export const endpoint = "wss://panel-dev.orbit-panel.test:5173/__conn/nodes-v1";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isId(value) {
  return typeof value === "string" && uuidPattern.test(value);
}

export async function readNodes(bridge, signal) {
  const request = await fetch(new URL("/api/send", bridge.url), {
    method: "POST",
    headers: { Authorization: "Bearer " + bridge.token, "Content-Type": "application/json" },
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal,
    body: JSON.stringify({
      method: "GET",
      url: "https://gateway.orbit/api/v1/nodes",
      headers: [{ name: "Accept", value: "application/json" }],
      body: null,
      timeoutMs: 15000,
    }),
  });
  if (request.status === 401 || request.status === 403) throw new Error("denied");
  if (!request.ok) throw new Error("read_failed");
  const response = await request.json();
  if ([401, 403].includes(response.status)) throw new Error("denied");
  if (response.status !== 200 || response.error || response.truncated)
    throw new Error("read_failed");
  const nodes = JSON.parse(response.body).data;
  if (!Array.isArray(nodes) || nodes.length > 2048) throw new Error("read_failed");
  return nodes.map((node) => {
    const name = node.name;
    const state = node.agent?.state ?? node.status;
    if (![name, state].every((v) => typeof v === "string" && v.length > 0 && v.length <= 256)) {
      throw new Error("read_failed");
    }
    return { name, state };
  });
}

export class NodesSession {
  constructor({
    connect = () => new WebSocket(endpoint),
    read = readNodes,
    changed = () => {},
    now = Date.now,
  } = {}) {
    Object.assign(this, { connect, read, changed, now });
    this.session = null;
    this.reason = "Detached";
  }

  status() {
    const s = this.session;
    if (!s) return { state: "detached", reason: this.reason };
    return { state: s.state, browser: s.browser, desktop: s.desktop, receipt: s.receipt };
  }

  detach(reason = "Detached") {
    const s = this.session;
    this.session = null;
    this.reason = reason;
    if (s) {
      clearInterval(s.timer);
      s.abort.abort();
      if (s.ws.readyState === 1) s.ws.send(JSON.stringify({ type: "detach" }));
      s.ws.close();
    }
    this.changed();
    return this.status();
  }

  attach(browser, bridge) {
    if (!isId(browser)) throw new Error("Enter the instance browser ID");
    if (this.session) throw new Error("Detach the current session first");
    if (!bridge) throw new Error("Open Nodes Relay in Conn to enable the desktop bridge");
    const ws = this.connect();
    const s = {
      ws,
      browser,
      bridge,
      state: "connecting",
      desktop: null,
      receipt: null,
      abort: new AbortController(),
      pending: false,
      checkingHealth: false,
      deadline: this.now() + 30000,
    };
    this.session = s;
    s.timer = setInterval(() => this.check(s), 1000);
    ws.onclose = (event) => {
      if (this.session !== s) return;
      const reasons = {
        4000: "Browser detached.",
        4001: "Browser disconnected.",
        4003: "The browser rejected this desktop ID.",
        4004: "Browser ID expired or unknown.",
        4008: "Heartbeat expired.",
        4009: "Browser already has an offer.",
        4010: "Pairing timed out.",
        1013: "Relay is at capacity.",
      };
      this.detach((reasons[event?.code] ?? "Connection lost.") + " Start a new pairing.");
    };
    ws.onmessage = (event) => {
      if (!this.check(s)) return;
      this.receive(s, event.data).catch(() => {
        if (this.session === s) this.detach("Unexpected relay message. Start a new pairing.");
      });
    };
    this.changed();
    return this.status();
  }

  check(s) {
    if (this.session !== s) return false;
    if (this.now() < s.deadline) return true;
    this.detach("Session expired. Start a new pairing.");
    return false;
  }

  async receive(s, raw) {
    if (typeof raw !== "string" || raw.length > 512) throw new Error("protocol");
    const msg = JSON.parse(raw);
    const keys = Object.keys(msg).sort().join(",");
    const send = (data) => s.ws.send(JSON.stringify(data));
    if (s.state === "connecting" && keys === "id,type" && msg.type === "hello" && isId(msg.id)) {
      s.desktop = msg.id;
      s.state = "offered";
      s.deadline = this.now() + 120000;
      send({ type: "offer", browser: s.browser });
    } else if (s.state === "offered" && keys === "type" && msg.type === "ready") {
      s.state = "ready";
      s.deadline = this.now() + 8000;
    } else if (s.state === "ready" && keys === "type" && msg.type === "ping") {
      if (s.checkingHealth) return;
      s.checkingHealth = true;
      // The CEF renderer can still answer messages while the native desktop is suspended.
      try {
        const response = await fetch(new URL("/health", s.bridge.url), {
          headers: { Authorization: "Bearer " + s.bridge.token },
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
          referrerPolicy: "no-referrer",
          signal: s.abort.signal,
        });
        if (!this.check(s)) return;
        if (!response.ok) throw new Error("bridge unavailable");
        s.deadline = this.now() + 8000;
        send({ type: "pong" });
      } catch {
        if (this.session === s) this.detach("Desktop bridge unavailable. Start a new pairing.");
      } finally {
        s.checkingHealth = false;
      }
      return;
    } else if (
      s.state === "ready" &&
      keys === "id,type" &&
      msg.type === "read" &&
      isId(msg.id) &&
      !s.pending
    ) {
      s.pending = true;
      s.receipt = null;
      try {
        const rows = await this.read(s.bridge, s.abort.signal);
        if (!this.check(s)) return;
        const hash = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(JSON.stringify([msg.id, rows])),
        );
        if (!this.check(s)) return;
        const digest = Array.from(new Uint8Array(hash), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        send({ type: "result", id: msg.id, rows });
        s.receipt = { id: msg.id, count: rows.length, digest };
      } catch (error) {
        if (!this.check(s)) return;
        const code = error.message === "denied" ? "denied" : "read_failed";
        send({ type: "error", id: msg.id, code });
        s.receipt = { id: msg.id, code };
      } finally {
        s.pending = false;
      }
    } else {
      throw new Error("protocol");
    }
    this.changed();
  }
}
