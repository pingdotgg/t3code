// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process"; import * as Crypto from "node:crypto"; import * as FS from "node:fs"; import * as P from "node:path";
import { out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts"; import * as M from "./e2eMore.ts";
export const uid = () => Crypto.randomUUID();
export const dropGitEnv = () => { for (const k of Object.keys(process.env)) if (/^GIT_/i.test(k)) delete process.env[k]; };
/** Signs in with a one-time pairing link and speaks the app's WebSocket RPC. */
export async function connect(home, origin) {
  const p = D.deskCli(home, ["pair"]); const token = /#token=([^\s\x1b]+)/.exec(p.stdout + p.stderr)?.[1]; if (!token) throw new Error("pair: " + p.stdout + p.stderr);
  const r = await fetch(`${origin}/api/auth/browser-session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ credential: decodeURIComponent(token) }) });
  if (!r.ok) throw new Error(`session ${r.status} ${await r.text()}`); const cookie = r.headers.get("set-cookie").split(";")[0];
  const ws = new WebSocket(`${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=2`, { headers: { cookie } }); await new Promise((res, no) => { ws.onopen = res; ws.onerror = (e) => no(new Error("ws " + e.message)); });
  let n = 0; const live = new Map(); const send = (m) => ws.send(JSON.stringify(m));
  ws.onmessage = (e) => { const d = JSON.parse(String(e.data)); for (const m of Array.isArray(d) ? d : [d]) { if (m._tag === "Ping") { send({ _tag: "Pong" }); continue; } const h = live.get(String(m.requestId)); if (!h) { if (m._tag === "Defect") out("ws defect " + JSON.stringify(m).slice(0, 400)); continue; } if (m._tag === "Chunk") { h.chunk?.(m.values); send({ _tag: "Ack", requestId: m.requestId }); } else if (m._tag === "Exit") { live.delete(String(m.requestId)); m.exit._tag === "Success" ? h.res(m.exit.value) : h.no(new Error(JSON.stringify(m.exit).slice(0, 900))); } } };
  const timer = setInterval(() => ws.readyState === 1 && send({ _tag: "Ping" }), 5000);
  const call = (tag, payload, chunk, ms = 120_000) => new Promise((res, no) => { const id = String(++n); const t = chunk ? null : setTimeout(() => { live.delete(id); no(new Error(`${tag} no answer`)); }, ms); live.set(id, { res: (v) => { clearTimeout(t); res(v); }, no: (e) => { clearTimeout(t); no(e); }, chunk }); send({ _tag: "Request", id, tag, payload, headers: [] }); });
  return { call, cookie, close: () => { clearInterval(timer); ws.close(); } };
}
export const projectId = (home, dir) => { const rows = M.db(home)("select * from projection_projects"); const r = rows.find((r) => String(r.workspace_root).toLowerCase() === dir.toLowerCase()); if (!r) throw new Error("no project " + JSON.stringify(rows).slice(0, 600)); return r.project_id; };
export const recs = (home, table, thread) => M.db(home)(`select payload_json p from orchestration_v2_projection_${table} where thread_id = ?`, thread).map((r) => JSON.parse(r.p));
export const launch = async (ws, projectId, o) => { const threadId = o.threadId ?? uid(); await ws.call("orchestration.launchThread", { commandId: uid(), threadId, projectId, title: o.title, modelSelection: { instanceId: o.provider, model: o.model }, runtimeMode: o.mode ?? "full-access", interactionMode: "default", workspaceStrategy: o.root ? { type: "root" } : { type: "worktree", baseRef: "main", branch: `t3/${threadId.slice(0, 8)}` }, initialMessage: { messageId: uid(), text: o.text ?? "Go", attachments: [] } }); return threadId; };
export const worktree = (home, t) => recs(home, "threads", t)[0]?.worktreePath;
