// "Use my own subscription": runs on a computer the user owns, dials out to the gateway, and makes model calls with a key that never leaves here.
// Only the models listed may be used, and only a machine with a live lease can ask.
import fs from "node:fs";
import { gateway, HUB } from "./gateway.mjs";

// MODEL_BASE_URL is an Anthropic and OpenAI compatible endpoint this computer may use; MODEL_KEY_FILE holds its key.
const KEY = fs.readFileSync(process.env.MODEL_KEY_FILE, "utf8").trim(),
  BASE = process.env.MODEL_BASE_URL,
  ALLOW = process.env.MODELS.split(","),
  MAX = Number(process.env.MAX_CALLS ?? 4000); // per day
const parts = new Map();
let n = 0,
  bytes = 0,
  day = 0,
  heard = Date.now(),
  ws;
async function dial() {
  const { token } = await gateway("relay");
  ws = new WebSocket(`${HUB.replace("http", "ws")}/relay`, ["t3cloud", token]);
  heard = Date.now();
  const me = ws;
  ws.onopen = () => console.log(new Date().toISOString(), "connected");
  ws.onclose = () => {
    if (ws === me)
      setTimeout(
        () =>
          dial().catch((e) => {
            console.log(String(e.message));
            setTimeout(dial, 3000);
          }),
        500,
      );
  };
  ws.onmessage = ({ data }) => {
    heard = Date.now();
    const m = JSON.parse(data);
    if (m._tag) return;
    const p = (parts.get(m.id) ?? "") + m.part;
    if (m.more) return void parts.set(m.id, p);
    parts.delete(m.id);
    serve(me, JSON.parse(p)).catch((e) => {
      me.send(JSON.stringify({ id: m.id, head: { status: 502 }, end: true }));
      console.log("failed", e.message);
    });
  };
}
async function serve(me, c) {
  const say = (o) => me.send(JSON.stringify({ id: c.id, ...o })),
    t = Date.now();
  let model = null;
  try {
    model = JSON.parse(c.body ?? "{}").model ?? null;
  } catch {}
  const today = Math.floor(Date.now() / 864e5);
  if (today !== day) {
    day = today;
    n = 0;
  }
  if (++n > MAX || (model && !ALLOW.includes(model))) {
    console.log("refused", model, n);
    return say({
      head: { status: 400, headers: { "content-type": "application/json" } },
      data: JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message:
            n > MAX ? "Today's limit for model calls is used up." : `${model} is not allowed here.`,
        },
      }),
      end: true,
    });
  }
  bytes += c.body?.length ?? 0;
  const r = await fetch(BASE + c.path, {
    method: c.method,
    headers: { ...c.headers, authorization: `Bearer ${KEY}` },
    body: c.body,
    signal: AbortSignal.timeout(280_000),
  });
  say({
    head: {
      status: r.status,
      headers: { "content-type": r.headers.get("content-type") ?? "application/json" },
    },
  });
  const d = new TextDecoder();
  let out = 0;
  if (r.body)
    for await (const x of r.body) {
      out += x.length;
      say({ data: d.decode(x, { stream: true }) });
    }
  say({ end: true });
  console.log(
    new Date().toISOString().slice(11, 19),
    n,
    c.path.split("?")[0],
    model,
    r.status,
    `${Math.round((c.body?.length ?? 0) / 1024)}KB up ${Math.round(out / 1024)}KB down ${Date.now() - t}ms`,
  );
}
setInterval(() => {
  if (ws?.readyState === 1) ws.send('{"_tag":"Ping"}');
  if (Date.now() - heard > 20_000) {
    const old = ws;
    ws = null;
    old?.close();
    dial().catch(() => {});
  }
}, 5000);
await dial();
