// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process"; import * as FS from "node:fs"; import * as Http from "node:http"; import * as OS from "node:os"; import * as P from "node:path";
import { out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts";
export const LABEL = FS.readFileSync(P.join(import.meta.dirname, "e2eLabel.txt"), "utf8").trim();
export const tmp = (n) => FS.mkdtempSync(P.join(FS.realpathSync.native(OS.tmpdir()), `e2e-${n}-`));
export const git = (cwd, ...a) => { const r = CP.spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], { cwd, encoding: "utf8" }); if (r.status) throw new Error(`git ${a.join(" ")}: ${r.stdout}${r.stderr}`); return r.stdout.trim(); };
export const repo = (dir, files = {}) => { FS.mkdirSync(dir, { recursive: true }); git(dir, "init", "-q", "-b", "main"); for (const [n, s] of Object.entries({ "README.md": `# ${P.basename(dir)}\n`, ...files })) { const f = P.join(dir, n); FS.mkdirSync(P.dirname(f), { recursive: true }); FS.writeFileSync(f, s); } git(dir, "add", "."); git(dir, "commit", "-qm", "init"); return dir; };
export const skill = (n, mark) => `---\nname: ${n}\ndescription: ${n} for the check\n---\n${mark}\n`;
const run = (cmd, args, opt = {}) => new Promise((res, no) => { const c = CP.spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opt }); let t = ""; c.stdout.on("data", (d) => (t += d)); c.stderr.on("data", (d) => (t += d)); c.on("exit", (x) => (x ? no(new Error(`${cmd} ${args.join(" ")}: ${t.slice(-1500)}`)) : res(t))); });
export async function npmExe(url, exe) {
  const dir = tmp("npm"), f = P.join(dir, "p.tgz"); FS.writeFileSync(f, Buffer.from(await (await fetch(url)).arrayBuffer())); await run("C:\\Windows\\System32\\tar.exe", ["-xzf", f, "-C", dir]);
  const hit = FS.readdirSync(dir, { recursive: true }).map(String).find((x) => P.basename(x).toLowerCase() === exe); if (!hit) throw new Error(`no ${exe} in ${url}`);
  const p = P.join(dir, hit); out(`${exe} ${CP.spawnSync(p, ["--version"], { encoding: "utf8" }).stdout.trim()}`); return p;
}
export const claudeExe = () => npmExe("https://registry.npmjs.org/@anthropic-ai/claude-code-win32-x64/-/claude-code-win32-x64-2.1.357.tgz", "claude.exe");
export const codexExe = () => npmExe("https://registry.npmjs.org/@openai/codex/-/codex-0.180.0-win32-x64.tgz", "codex.exe");
export const npmInstall = async (spec) => { const dir = tmp("pi"); await run("npm", ["install", "--no-audit", "--no-fund", "--prefix", dir, spec], { shell: true }); return P.join(dir, "node_modules", ".bin"); };
const txt = (c) => (typeof c === "string" ? c : (c ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n"));
const strip = (s) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
/** Local stand-in for the Anthropic and OpenAI APIs. `plan(said, results)` may return [tool, input]; `usage(said)` the context size. */
export async function api({ plan = () => null, usage = () => 10 } = {}) {
  const reqs = [];
  const s = Http.createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)).on("end", async () => {
    let j = {}; try { j = JSON.parse(b); } catch {}
    const J = (c, o) => { r.writeHead(c, { "content-type": "application/json" }); r.end(JSON.stringify(o)); };
    if (/\/responses/.test(q.url) && q.method === "POST") {
      reqs.push({ kind: "codex", t: Date.now(), raw: b, said: (j.input ?? []).filter((x) => x.role === "user").slice(-1).map((x) => txt((x.content ?? []).map((y) => ({ type: "text", text: y.text ?? "" })))).join("\n") });
      const id = `resp_${Date.now()}`, item = { type: "message", id: `m_${Date.now()}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done.", annotations: [] }] };
      r.writeHead(200, { "content-type": "text/event-stream" }); const e = (type, d) => r.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
      e("response.created", { response: { id } }); e("response.output_item.done", { output_index: 0, item }); e("response.completed", { response: { id, output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } } }); r.end(); return;
    }
    if (q.url.includes("count_tokens")) return J(200, { input_tokens: 10 });
    if (!q.url.startsWith("/v1/messages")) return J(404, { error: { type: "not_found_error", message: "not here" } });
    const ms = j.messages ?? []; let a = -1; ms.forEach((m, i) => { if (m.role === "assistant" && !(Array.isArray(m.content) && m.content.some((c) => c.type === "tool_use"))) a = i; });
    const fresh = ms.slice(a + 1).filter((m) => m.role === "user"), said = fresh.map((m) => strip(txt(m.content))).filter(Boolean).join("\n---\n");
    const results = fresh.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_result") : []));
    const compact = /create a detailed summary/i.test(txt(ms.at(-1)?.content)); const main = compact || ((j.tools ?? []).length > 3 && !/SUGGESTION MODE/.test(said));
    const step = main && !compact ? plan(said, results.map((x) => x.content), j.tools ?? []) : null;
    if (main) reqs.push({ kind: "claude", t: Date.now(), compact, said, raw: JSON.stringify(ms), n: results.length, images: fresh.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === "image") : [])).length, call: step?.[0] });
    if (main && !step) { await sleep(800); await globalThis.e2eHold?.(said); }
    const u = { input_tokens: main && !compact ? usage(said) : 10, output_tokens: 9, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, id = `msg_${Date.now()}`;
    const content = step ? { type: "tool_use", id: `toolu_${Date.now()}`, name: step[0], input: step[1] } : { type: "text", text: compact ? "<summary>The user asked short test questions and got short answers.</summary>" : main ? "Done." : "Check the forms" }, stop = step ? "tool_use" : "end_turn";
    if (!j.stream) return J(200, { id, type: "message", role: "assistant", model: j.model, content: [content], stop_reason: stop, stop_sequence: null, usage: u });
    r.writeHead(200, { "content-type": "text/event-stream" }); const e = (t, d) => r.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`);
    e("message_start", { message: { id, type: "message", role: "assistant", model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: u } });
    e("content_block_start", { index: 0, content_block: step ? { ...content, input: {} } : { type: "text", text: "" } }); e("content_block_delta", { index: 0, delta: step ? { type: "input_json_delta", partial_json: JSON.stringify(content.input) } : { type: "text_delta", text: content.text } });
    e("content_block_stop", { index: 0 }); e("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 9 } }); e("message_stop", {}); r.end();
  }); });
  await new Promise((res) => s.listen(0, "127.0.0.1", res)); const url = `http://127.0.0.1:${s.address().port}`;
  return { reqs, url, env: (root) => ({ ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "placeholder", CLAUDE_CONFIG_DIR: P.join(root, "claude"), DISABLE_AUTOUPDATER: "1" }), close: () => s.close() };
}
export const claudeSettings = (exe) => ({ claudeAgent: { driver: "claudeAgent", enabled: true, config: { enabled: true, binaryPath: exe } } });
export const until = async (f, ms = 40_000, what = "") => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await sleep(250); } if (what) throw new Error(`timed out: ${what}`); return null; };
export const must = (home, args) => { const r = D.deskCli(home, args); if (r.status) throw new Error(`${args.join(" ")}: ${r.stdout}${r.stderr}`); return r.stdout; };
export const start = async (home, proj, msg, provider = "claudeAgent", model = "claude-haiku-5-5", ...x) => { let r; for (let i = 0; i < 20; i++) { r = D.deskCli(home, ["thread", "start", "--json", "--provider", provider, "--model", model, ...x, proj, msg]); const id = r.stdout?.match(/"threadId":\s*"([^"]+)/)?.[1]; if (r.status === 0 && id) return id; await sleep(1500); } throw new Error(`thread start ${provider}: ${r.stdout}${r.stderr}`); };
export const text = (page) => page.evaluate(() => document.body.innerText);
export const tail = async (page, n = 400) => (await text(page)).slice(-n).replace(/\n+/g, " / ");
export const say = async (page, msg, scope = "") => { const e = page.locator(`${scope} [contenteditable="true"]`.trim()).filter({ visible: true }).last(); await e.click(); await page.keyboard.insertText(msg); await sleep(500); await page.keyboard.press("Enter"); await sleep(400); if ((await e.innerText()).trim().startsWith("/")) { await page.keyboard.press("Enter"); await sleep(300); } };
export const size = (a, w = 1440, h = 900) => a.app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), [w, h]);
export const shot = async (page, n) => D.png(`${LABEL.split("@")[0]}-${n}`, await page.screenshot());
/** Runs one named part; a stop is printed with a screenshot and does not end the others. */
export const part = async (page, name, f) => { try { await f(); } catch (e) { out(`${LABEL} STOPPED ${name}: ${String(e.stack ?? e).slice(0, 900)}`); try { out(`${LABEL} screen ${await tail(page, 700)}`); await shot(page, `stopped-${name}`); } catch {} } };

/** Windows package of this revision, driven over its debugging port. */
export function pack() {
  const o = P.join(OS.tmpdir(), "e2e-pack"); let err = "";
  try { D.sh(process.execPath, ["scripts/build-desktop-artifact.ts", "--platform", "win", "--target", "dir", "--arch", "x64", "--skip-build", "--keep-stage", "--output-dir", o, "--verbose"], { env: D.cleanEnv(), timeout: 900_000 }); } catch (e) { err = String(e.message).slice(-300); }
  for (const base of [o, OS.tmpdir()]) { if (!FS.existsSync(base)) continue; const hit = FS.readdirSync(base, { recursive: true }).map(String).find((f) => /win-unpacked[\\/]T3 Code[^\\/]*\.exe$/i.test(f)); if (hit) { out(`packaged ${P.basename(hit)}${err ? `, script ended with: ${err.replace(/\s+/g, " ")}` : ""}`); return P.join(base, hit); } }
  throw new Error(`no package: ${err}`);
}
export async function launch(root, settings, extra) {
  if (LABEL !== "packaged") return D.launch(root, settings, extra);
  const exe = pack(), home = P.join(root, "home"), ud = P.join(home, "userdata"), runtime = P.join(ud, "server-runtime.json"); for (const d of [ud, P.join(root, "roaming"), P.join(root, "local")]) FS.mkdirSync(d, { recursive: true }); FS.writeFileSync(P.join(ud, "settings.json"), JSON.stringify(settings));
  let log = ""; const c = CP.spawn(exe, ["--remote-debugging-port=0"], { cwd: P.dirname(exe), env: D.cleanEnv({ T3CODE_HOME: home, T3CODE_DESKTOP_USER_DATA_DIR: P.join(root, "ud"), T3CODE_DISABLE_AUTO_UPDATE: "true", APPDATA: P.join(root, "roaming"), LOCALAPPDATA: P.join(root, "local"), ...extra }) }); c.stdout.on("data", (d) => (log += d)); c.stderr.on("data", (d) => (log += d));
  const ws = await until(() => /DevTools listening on (ws:\S+)/.exec(log)?.[1], 60_000, "debugging port"); const b = await D.pw().chromium.connectOverCDP(ws); const page = await until(() => b.contexts()[0]?.pages()[0], 60_000, "window");
  await until(() => FS.existsSync(runtime), 120_000, `backend ${log.slice(-800)}`); await page.waitForFunction(() => !!window.desktopBridge); await sleep(1500);
  const state = () => JSON.parse(FS.readFileSync(runtime, "utf8")); const { environmentId } = await (await fetch(`${state().origin}/.well-known/t3/environment`)).json();
  return { app: { evaluate: async () => {} }, page, home, state, environmentId, log: () => log, port: new URL(ws).port, onboarded: async () => { await page.evaluate(async () => { const now = (await window.desktopBridge.getClientSettings()) ?? {}; await window.desktopBridge.setClientSettings({ ...now, onboardingCompletedAt: new Date().toISOString() }); }); await page.reload(); await sleep(3000); }, go: async (h) => { await page.evaluate((h) => { location.hash = h; }, h); await sleep(1500); }, close: async () => { await b.close().catch(() => {}); CP.spawnSync("taskkill", ["/pid", String(c.pid), "/T", "/F"]); } };
}
