// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process"; import * as FS from "node:fs"; import * as Http from "node:http"; import * as P from "node:path";
import { out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts"; import * as K from "./e2eKit.ts";
export const ocExe = () => K.npmExe("https://registry.npmjs.org/@opencode/cli-windows-x64/-/cli-windows-x64-2.6.7.tgz", "opencode.exe");
export const txt = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p.text ?? "").join("\n") : "");
const headings = (m) => { const h = [...new Set(m.map((x) => txt(x.content)).join("\n").match(/^#{2,3} [A-Z][^\n]{2,40}$/gm) ?? [])]; return h.length > 2 ? h.map((x) => `${x}\n- Remember the words`).join("\n\n") : null; };
/** Loopback chat-completions endpoint. `answer(messages, req)` returns { say } | { call: [name, args] } | { fail } and may wait. Title requests carry no tools. */
export async function chat(answer) {
  const s = Http.createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)).on("end", async () => {
    if (q.method === "GET") { r.writeHead(200, { "content-type": "application/json" }); return r.end(JSON.stringify({ object: "list", data: [{ id: "a", object: "model" }] })); }
    let j = {}; try { j = JSON.parse(b); } catch {} const a = (j.tools?.length ?? 0) > 0 ? await answer(j.messages ?? [], { r, tools: j.tools.map((t) => t.function?.name) }) : { say: headings(j.messages ?? []) ?? "Shop check" }; if (!a || r.destroyed) return;
    if (a.fail) { r.writeHead(400, { "content-type": "application/json" }); return r.end(JSON.stringify({ error: { message: a.fail, type: "invalid_request_error" } })); }
    r.writeHead(200, { "content-type": "text/event-stream" }); const e = (o) => r.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: j.model, ...o })}\n\n`);
    e({ choices: [{ index: 0, delta: a.call ? { role: "assistant", tool_calls: [{ index: 0, id: "call_" + Math.random().toString(36).slice(2), type: "function", function: { name: a.call[0], arguments: JSON.stringify(a.call[1]) } }] } : { role: "assistant", content: a.say }, finish_reason: null }] });
    e({ choices: [{ index: 0, delta: {}, finish_reason: a.call ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3000, completion_tokens: 9, total_tokens: 3009 } }); r.end("data: [DONE]\n\n");
  }); });
  await new Promise((res) => s.listen(0, "127.0.0.1", res)); const url = `http://127.0.0.1:${s.address().port}/v1`;
  return { url, config: JSON.stringify({ provider: { loop: { npm: "@ai-sdk/openai-compatible", name: "Loop", options: { baseURL: url, apiKey: "not-a-secret" }, models: { a: { name: "Model A", tool_call: true, limit: { context: 128000, output: 4000 } } } } }, small_model: "loop/a", model: "loop/a" }), close: () => { s.closeAllConnections(); s.close(); } };
}
/** One private OpenCode home, used by T3 and by direct CLI calls alike. */
export function home(root, config) {
  const user = P.join(root, "user"), conf = P.join(user, ".config"); FS.mkdirSync(P.join(conf, "opencode"), { recursive: true }); FS.writeFileSync(P.join(conf, "opencode", "opencode.json"), config);
  return { USERPROFILE: user, XDG_CONFIG_HOME: conf, XDG_DATA_HOME: P.join(user, "data"), XDG_STATE_HOME: P.join(user, "state"), XDG_CACHE_HOME: P.join(user, "cache"), OPENCODE_DISABLE_AUTOUPDATE: "1" };
}
export const settings = (exe, env) => ({ providerInstances: { oc1: { driver: "opencode", displayName: "OpenCode", enabled: true, environment: Object.entries(env).map(([name, value]) => ({ name, value, sensitive: false })), config: { enabled: true, binaryPath: exe } } }, defaultModelSelection: { instanceId: "oc1", model: "loop/a" } });
export const run = (exe, args, env, cwd, ms = 40_000) => new Promise((res) => { const c = CP.spawn(exe, args, { cwd, env: D.cleanEnv(env), stdio: ["ignore", "pipe", "pipe"] }); let t = ""; c.stdout.on("data", (d) => (t += d)); c.stderr.on("data", (d) => (t += d)); const k = setTimeout(() => CP.spawnSync("taskkill", ["/pid", String(c.pid), "/T", "/F"]), ms); c.on("exit", (code) => { clearTimeout(k); res({ code, t }); }); });
export const procs = () => (CP.spawnSync("tasklist", ["/FI", "IMAGENAME eq opencode.exe", "/FO", "CSV", "/NH"], { encoding: "utf8" }).stdout.match(/"opencode\.exe"/gi) ?? []).length;
export const kill = () => { const n = procs(); CP.spawnSync("taskkill", ["/IM", "opencode.exe", "/T", "/F"]); return n; };
export const past = async (page) => { for (const n of ["Start without an agent", "Start"]) { const b = page.getByRole("button", { name: n, exact: true }).filter({ visible: true }).first(); if (await b.count()) { await b.click(); await sleep(2000); } } };
export const stops = (page) => page.getByRole("button", { name: /stop/i }).filter({ visible: true }).evaluateAll((b) => b.map((x) => x.getAttribute("aria-label") ?? x.innerText));
