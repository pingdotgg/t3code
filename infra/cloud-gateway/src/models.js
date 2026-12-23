import { VENDORS } from "./options.js";
// Model calls. A VM only ever holds its own short-lived slot token; the real key or subscription stays outside, and a replaced slot is cut off here too.
const KEEP = [
  "accept",
  "anthropic-beta",
  "anthropic-version",
  "content-type",
  "openai-beta",
  "originator",
  "session_id",
  "user-agent",
  "x-app",
  "x-client-request-id",
  "x-goog-api-client",
  "anthropic-dangerous-direct-browser-access",
];
export const Models = {
  async model(req, slot, epoch) {
    const s = this.slot(slot),
      url = new URL(req.url),
      [, , vendor] = url.pathname.split("/"),
      path =
        url.pathname.slice(`/model/${vendor}`.length) +
        url.search.replace(/([?&])key=[^&]*&?/, "$1").replace(/[?&]$/, "");
    if (!s || s.epoch !== epoch)
      return Response.json(
        {
          type: "error",
          error: { type: "permission_error", message: "This machine was replaced. Stop." },
        },
        { status: 403 },
      );
    const headers = Object.fromEntries(
        KEEP.map((k) => [k, req.headers.get(k)]).filter(([, v]) => v),
      ),
      body = req.method === "GET" ? undefined : await req.text();
    this.q(
      "update slots set calls=coalesce(calls,0)+1, sent=coalesce(sent,0)+? where name=?",
      body?.length ?? 0,
      slot,
    );
    const v = VENDORS[vendor],
      proxy = this.option("models") === "proxy" && vendor !== "gemini",
      no = (message) =>
        Response.json(
          { type: "error", error: { type: "invalid_request_error", message } },
          { status: 400 },
        );
    if (!v) return no("T3 Cloud does not know this model provider.");
    if (!proxy) {
      const key =
        (await this.secret(`key.${vendor}`)) ?? this.env[`${vendor.toUpperCase()}_API_KEY`];
      if (!key)
        return no(
          `Add your ${v.name} API key in T3 Cloud's options, then send your message again.`,
        );
      return fetch(v.base + path, {
        method: req.method,
        headers: { ...headers, ...(vendor === "anthropic" ? { "x-api-key": key } : v.head(key)) },
        body,
      });
    }
    const at = this.option("proxyUrl");
    if (at)
      return fetch(at + path, {
        method: req.method,
        headers: { ...headers, authorization: `Bearer ${(await this.secret("proxyKey")) ?? ""}` },
        body,
      });
    const find = () => this.ctx.getWebSockets("relay").find((w) => w.readyState === 1),
      link = this.get("relay") ?? {};
    let relay = find();
    /* a blink, such as this gateway restarting, is waited out */ if (
      !relay &&
      (link.on || Date.now() - (link.lost ?? 0) < 60_000)
    )
      for (let i = 0; i < 100 && !relay; i++) {
        await new Promise((ok) => setTimeout(ok, 250));
        relay = find();
      } // "my own subscription" mode: a computer the user owns dials in and makes the call
    if (!relay)
      return Response.json(
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message:
              "Your proxy isn't connected right now. Start it, or switch T3 Cloud's options to your own API keys, then send your message again.",
          },
        },
        { status: 400 },
      ); // a clear no at once, instead of minutes of retries
    const id = crypto.randomUUID(),
      { readable, writable } = new TransformStream(),
      w = writable.getWriter(),
      enc = new TextEncoder();
    let head;
    const got = new Promise((ok) => (head = ok));
    const timer = setTimeout(() => {
      this.calls.delete(id);
      head({ status: 504 });
    }, 120_000);
    this.calls.set(id, {
      head,
      data: (d) => w.write(enc.encode(d)).catch(() => {}),
      end: () => {
        this.calls.delete(id);
        w.close().catch(() => {});
      },
    });
    const all = JSON.stringify({ id, vendor, method: req.method, path, headers, body });
    for (let i = 0; i < all.length; i += 900_000)
      relay.send(
        JSON.stringify({ id, more: i + 900_000 < all.length, part: all.slice(i, i + 900_000) }),
      );
    const h = await got;
    clearTimeout(timer);
    return new Response(readable, { status: h.status, headers: h.headers ?? {} });
  },
  fromRelay(m) {
    const c = this.calls.get(m.id);
    if (!c) return;
    if (m.head) c.head(m.head);
    if (m.data) c.data(m.data);
    if (m.end) c.end();
  },
};
