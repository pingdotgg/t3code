// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process"; import * as FS from "node:fs"; import * as Http from "node:http"; import * as P from "node:path";
import { out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts";
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
export const db = (home) => (sql, ...a) => { const d = new DatabaseSync(P.join(home, "userdata", "statev2.sqlite"), { readOnly: true }); try { return d.prepare(sql).all(...a); } finally { d.close(); } };
/** Same timing hook on base and head, off unless its file exists. */
export const patchAdapter = (anchor, code) => { const f = P.join(D.server, "src/orchestration-v2/Adapters/ClaudeAdapter.ts"), s = FS.readFileSync(f, "utf8"); if (s.split(anchor).length !== 2) throw new Error("anchor"); FS.writeFileSync(f, s.replace(anchor, () => code)); };
export const cliAsync = (home, args) => new Promise((res) => { const c = CP.spawn(process.execPath, [P.join(D.server, "src/bin.ts"), ...args, "--base-dir", home], { env: D.cleanEnv(), cwd: P.dirname(home), stdio: ["ignore", "pipe", "pipe"] }); let t = ""; c.stdout.on("data", (d) => (t += d)); c.stderr.on("data", (d) => (t += d)); c.on("exit", (code) => res({ code, text: t })); });
export const thread = async (home, args) => { for (let i = 0; i < 20; i++) { const r = await cliAsync(home, ["thread", "start", "--json", ...args]); const id = r.text.match(/"threadId":\s*"([^"]+)/)?.[1]; if (r.code === 0 && id) return id; if (i === 19) throw new Error(r.text.slice(-1500)); await sleep(1500); } };
export const tx = (c) => (typeof c === "string" ? c : (c ?? []).map((x) => (x.type === "text" ? x.text : x.type === "tool_result" ? "[result] " + tx(x.content) : "")).join("\n"));
/** Anthropic stand-in. `answer(j, fresh)` returns { blocks, gap?, wait? }. */
export async function claudeApi(answer) {
  const s = Http.createServer(async (q, r) => { let b = ""; for await (const c of q) b += c; const J = (o, c = 200) => { r.writeHead(c, { "content-type": "application/json" }); r.end(JSON.stringify(o)); };
    if (q.url.includes("count_tokens")) return J({ input_tokens: 10 }); if (!q.url.startsWith("/v1/messages")) return J({}, 404);
    const j = JSON.parse(b), ms = j.messages ?? [], fresh = ms.slice(ms.map((m) => m.role).lastIndexOf("assistant") + 1).map((m) => tx(m.content)).join("\n");
    const { blocks, gap = 0, wait } = answer(j, fresh); await wait; const stop = blocks[0].type === "tool_use" ? "tool_use" : "end_turn", m = { id: "msg_" + Date.now() + Math.random(), type: "message", role: "assistant", model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
    if (!j.stream) return J({ ...m, content: blocks, stop_reason: stop }); r.writeHead(200, { "content-type": "text/event-stream" }); const e = (t, d) => r.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`); e("message_start", { message: m });
    for (const [index, k] of blocks.entries()) { e("content_block_start", { index, content_block: k.type === "text" ? { type: "text", text: "" } : { ...k, input: {} } }); if (k.type === "text") for (const w of k.text.split(" ")) { e("content_block_delta", { index, delta: { type: "text_delta", text: w + " " } }); if (gap) await sleep(gap); } else e("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(k.input) } }); e("content_block_stop", { index }); }
    e("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } }); e("message_stop", {}); r.end(); });
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); return { url: `http://127.0.0.1:${s.address().port}`, close: () => { s.closeAllConnections(); s.close(); } };
}
export const apiEnv = (url) => ({ ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "placeholder", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_TOOL_SEARCH: "false" });
