// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process"; import * as FS from "node:fs"; import * as Net from "node:net"; import * as OS from "node:os"; import * as P from "node:path";
const WIN = process.platform === "win32", dir = import.meta.dirname, bin = P.join(dir, "bin.ts"), core = P.join(dir, "vcs", "GitVcsDriverCore.ts");
const put = (t) => { for (let i = 0; ; i++) { try { FS.writeSync(1, t); return; } catch (e) { if (e.code !== "EAGAIN" || i > 400) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); } } };
const out = (s) => put(`E2E ${s}\n`), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const k of Object.keys(process.env)) if (/^GIT_/i.test(k)) delete process.env[k];
const env = (extra) => { const e = { ...process.env, T3CODE_TELEMETRY_ENABLED: "0", DO_NOT_TRACK: "1", ...extra }; for (const k of ["VITEST", "NODE_ENV", "T3CODE_PORT", "T3CODE_HOST", "T3CODE_HOME", "NODE_OPTIONS"]) delete e[k]; return e; };
const id = ["-c", "user.email=demo@example.invalid", "-c", "user.name=demo"];
const git = (cwd, ...a) => { const r = CP.spawnSync("git", [...id, ...a], { cwd, encoding: "utf8" }); if (r.status) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
const port = () => new Promise((res) => { const s = Net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
async function start(home, trace) {
  FS.mkdirSync(P.join(home, "userdata"), { recursive: true }); FS.mkdirSync(trace, { recursive: true });
  FS.writeFileSync(P.join(home, "userdata", "settings.json"), JSON.stringify({ automaticGitFetchInterval: 5000 }));
  const p = await port(), state = P.join(home, "userdata", "server-runtime.json"); let text = "";
  const child = CP.spawn(process.execPath, [bin, "--base-dir", home, "--host", "127.0.0.1", "--port", String(p), "--no-browser", "--log-level", "info"], { env: env({ GIT_TRACE2_EVENT: trace }), cwd: P.dirname(home), stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (d) => (text += d)); child.stderr.on("data", (d) => (text += d));
  const origin = `http://127.0.0.1:${p}`;
  for (let i = 0; ; i++) { if (child.exitCode !== null || i > 480) throw new Error("no start: " + text.slice(-3000)); if (FS.existsSync(state)) { try { if ((await fetch(`${origin}/.well-known/t3/environment`)).ok) break; } catch {} } await sleep(250); }
  const pair = CP.spawnSync(process.execPath, [bin, "pair", "--base-dir", home], { env: env({}), cwd: P.dirname(home), encoding: "utf8" });
  const token = /#token=([^\s\x1b]+)/.exec(pair.stdout + pair.stderr)?.[1]; if (!token) throw new Error("pair failed");
  const r = await fetch(`${origin}/api/auth/browser-session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ credential: decodeURIComponent(token) }) });
  if (!r.ok) throw new Error(`session ${r.status}`);
  const ws = new WebSocket(`${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=2`, { headers: { cookie: r.headers.get("set-cookie").split(";")[0] } });
  await new Promise((res, no) => { ws.onopen = res; ws.onerror = (e) => no(new Error("ws " + e.message)); });
  let n = 0; const live = new Map(), send = (m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
  ws.onmessage = (e) => { const d = JSON.parse(String(e.data)); for (const m of Array.isArray(d) ? d : [d]) { if (m._tag === "Ping") send({ _tag: "Pong" }); else if (m._tag === "Chunk") send({ _tag: "Ack", requestId: m.requestId }); else if (m._tag === "Exit") { const h = live.get(String(m.requestId)); live.delete(String(m.requestId)); if (h) h(m.exit); else if (m.exit._tag !== "Success") out("stream ended " + JSON.stringify(m.exit).slice(0, 300)); } else if (m._tag === "Defect") out("defect " + JSON.stringify(m).slice(0, 300)); } };
  const timers = [setInterval(() => send({ _tag: "Ping" }), 5000)];
  const ask = (tag, payload) => new Promise((res) => { const q = String(++n); live.set(q, res); send({ _tag: "Request", id: q, tag, payload, headers: [] }); });
  const watch = async (dirs) => {
    const report = () => ask("server.reportClientActivity", { clientId: "e2e", clientKind: "web", visible: true, focused: true, recentlyInteracted: true, scopes: dirs.map((cwd) => ({ type: "vcs-status", cwd })), observedAt: new Date().toISOString() });
    const x = await report(); if (x._tag !== "Success") throw new Error("activity " + JSON.stringify(x).slice(0, 500)); timers.push(setInterval(report, 10_000));
    for (const cwd of dirs) send({ _tag: "Request", id: String(++n), tag: "subscribeVcsStatus", payload: { cwd }, headers: [] });
  };
  const refs = async (cwd) => { const x = await ask("vcs.listRefs", { cwd }); return x._tag === "Success" ? JSON.stringify(x.value) : "ERR " + JSON.stringify(x).slice(0, 300); };
  const stop = async () => { timers.forEach(clearInterval); ws.close(); if (child.exitCode !== null) return; const gone = new Promise((r) => child.once("exit", r)); if (WIN) CP.spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]); else child.kill("SIGTERM"); await Promise.race([gone, sleep(8000)]); if (child.exitCode === null && !WIN) child.kill("SIGKILL"); await sleep(500); };
  return { home, trace, watch, refs, stop, text: () => text };
}
const traces = (trace) => FS.readdirSync(trace).map((f) => { let args = [], code = null, hook = [], errors = [], t = 0; for (const l of FS.readFileSync(P.join(trace, f), "utf8").split("\n")) { if (!l) continue; let e; try { e = JSON.parse(l); } catch { continue; } if (e.event === "start" && !args.length) { args = e.argv; t = Date.parse(e.time); } if (e.event === "exit" && !e.sid.includes("/")) code = e.code; if (e.event === "child_start" && e.child_class === "hook") hook.push(e.argv[0]); if (e.event === "error") errors.push(e.msg); } return { args, code, hook, errors, t }; });
/** One background fetch is the run that moves refs, or the dry run before it. */
export const fetches = (trace) => traces(trace).filter((x) => x.args.includes("fetch") && x.args.includes("--no-write-fetch-head"));
const isHooked = (x) => x.args.some((a) => a.startsWith("core.hooksPath=") && /fetch-hooks|tmp_objdir/.test(a)), isDry = (x) => x.args.includes("--dry-run");
export const summary = (list) => { const main = list.filter((x) => isHooked(x) || isDry(x)), bad = list.filter((x) => x.code !== 0 && x.code !== null); return { fetches: main.length, withHook: main.filter(isHooked).length, dryRun: main.filter(isDry).length, unfinished: list.filter((x) => x.code === null).length, failed: bad.length, hookFiles: new Set(list.flatMap((x) => x.hook)).size, errors: [...new Set(bad.flatMap((x) => x.errors).map((e) => String(e).replace(/[0-9a-f]{12,}/g, "<id>").replace(/([A-Za-z]:)?[\\/][^'"\s]*[\\/]/g, "…/").slice(0, 160)))].slice(0, 8) }; };
export function repos(root, count) {
  return Array.from({ length: count }, (_, i) => { const bare = P.join(root, `r${i}.git`), seed = P.join(root, `s${i}`), work = P.join(root, `w ${i} é'q`); git(root, "init", "-q", "--bare", "-b", "main", bare); git(root, "init", "-q", "-b", "main", seed); FS.writeFileSync(P.join(seed, "a"), "0"); git(seed, "add", "."); git(seed, "commit", "-qm", "0"); git(seed, "push", "-q", bare, "main"); git(root, "clone", "-q", bare, work); return { bare, seed, work, n: 0 }; });
}
export const advance = (r, branch = "main") => { r.n++; FS.writeFileSync(P.join(r.seed, "a"), String(r.n) + Math.random()); git(r.seed, "commit", "-qam", String(r.n)); git(r.seed, "push", "-q", r.bare, `HEAD:refs/heads/${branch}`); };
export const behind = (r, ref = "main") => { const t = CP.spawnSync("git", ["rev-parse", `refs/remotes/origin/${ref}`], { cwd: r.work, encoding: "utf8" }).stdout.trim(); return t !== git(r.bare, "rev-parse", ref); };
export const until = async (f, ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(400)) if (await f()) return true; return false; };
const use = (v) => FS.copyFileSync(P.join(dir, `e2e-${v}.txt`), core);
export const fsck = (list) => list.filter((r) => CP.spawnSync("git", ["fsck", "--connectivity-only"], { cwd: r.work }).status !== 0).length;
export const leftovers = (list) => list.flatMap((r) => FS.readdirSync(P.join(r.work, ".git", "objects")).filter((n) => n.startsWith("tmp_objdir"))).length;
/** Two servers on the same repositories until each version has made `goal` fetches. */
export async function pairRun(v, goal, count = 12) {
  use(v); const root = FS.realpathSync(FS.mkdtempSync(P.join(OS.tmpdir(), "e2e pair "))), list = repos(root, count), servers = [];
  try { for (const h of ["a", "b"]) servers.push(await start(P.join(root, `home ${h}`), P.join(root, `trace-${h}`))); for (const s of servers) await s.watch(list.map((r) => r.work));
    const total = () => servers.reduce((n, s) => n + summary(fetches(s.trace)).fetches, 0), from = Date.now();
    while (total() < goal && Date.now() - from < 420_000) { for (const r of list) advance(r); await sleep(3000); }
    const caught = await until(() => list.every((r) => !behind(r)), 90_000); await Promise.all(servers.map((s) => s.stop()));
    const s = summary(servers.flatMap((x) => fetches(x.trace))); out(`PAIR ${v} ${process.platform} ${JSON.stringify({ ...s, seconds: Math.round((Date.now() - from) / 1000), caughtUp: caught, fsckBad: fsck(list), leftovers: leftovers(list) })}`); return s;
  } finally { for (const s of servers) await s.stop(); }
}
/** Breaks the shared file or folder under one running server and looks at the next fetches. */
async function breakPart(v, part, ready) {
  const root = FS.realpathSync(FS.mkdtempSync(P.join(OS.tmpdir(), "e2e break "))), [r] = repos(root, 1), s = await start(P.join(root, "home a"), P.join(root, "trace")); ready();
  try { await s.watch([r.work]); advance(r); if (!(await until(() => !behind(r), 90_000))) throw new Error("first fetch never came");
    const top = P.join(s.home, "userdata", "fetch-hooks"), inner = P.join(top, FS.readdirSync(top).find((n) => /^[0-9a-f]{16}$/.test(n))), hook = P.join(inner, "reference-transaction"), good = FS.readFileSync(hook, "utf8"), ran = P.join(root, "foreign-ran");
    const mode = (f) => { try { return (FS.lstatSync(f).mode & 0o777).toString(8); } catch (e) { return e.code; } };
    let turn = 0; const step = async (name, change, undo) => {
      if (name !== "untouched" && turn++ % 4 !== part) return;
      await until(() => !behind(r), 60_000); const at = Date.now(); change(); advance(r); const caught = await until(() => !behind(r), 120_000); await sleep(1500);
      const x = summary(fetches(s.trace).filter((f) => f.t >= at)); let same = "gone"; try { same = FS.readFileSync(hook, "utf8") === good; } catch (e) { same = e.code; }
      out(`BREAK ${v} ${process.platform} | ${name} | refs caught up ${caught} | with hook ${x.withHook}, dry run ${x.dryRun}, failed ${x.failed} | file now ${mode(hook)}, contents right ${same} | foreign script ran ${FS.existsSync(ran)}`); undo?.();
    };
    await step("untouched", () => {});
    await step("other contents", () => FS.writeFileSync(hook, `#!/bin/sh\necho x > '${ran.replaceAll("\\", "/")}'\n`));
    if (!WIN) { for (const m of [0o644, 0o311, 0o777]) await step(`file mode ${m.toString(8)}`, () => FS.chmodSync(hook, m), () => FS.chmodSync(hook, 0o755)); for (const f of [top, inner]) for (const m of [0o600, 0o777]) await step(`${f === top ? "outer" : "inner"} folder mode ${m.toString(8)}`, () => FS.chmodSync(f, m), () => FS.chmodSync(f, 0o700)); }
    await step("file is a folder", () => { FS.rmSync(hook); FS.mkdirSync(hook); }, () => FS.rmSync(hook, { recursive: true, force: true }));
    await step("file missing", () => FS.rmSync(hook, { force: true }));
    await step("both folders missing", () => FS.rmSync(top, { recursive: true, force: true }));
    const other = P.join(root, "other"); const link = (f) => { FS.rmSync(other, { recursive: true, force: true }); FS.renameSync(f, other); FS.symlinkSync(other, f, "junction"); };
    for (const f of [inner, top]) await step(`${f === top ? "outer" : "inner"} folder is a link`, () => link(f), () => { FS.unlinkSync(f); FS.renameSync(other, f); });
    await s.refs(r.work); advance(r, "fresh"); await until(() => !behind(r, "fresh"), 60_000); await sleep(1000); out(`BREAK ${v} ${process.platform} | new branch listed ${(await s.refs(r.work)).includes("fresh")}`);
    out(`BREAK ${v} ${process.platform} | fsck bad ${fsck([r])}, private folders left ${leftovers([r])}, entries in fetch-hooks ${FS.readdirSync(top).length}`);
  } finally { await s.stop(); }
}
/** Starts four servers one after the other on the same source, then runs their cases side by side. */
export async function breakRun(v) { use(v); const parts = []; for (let i = 0; i < 4; i++) await new Promise((res) => parts.push(breakPart(v, i, res).catch((e) => { out(`BREAK ${v} part ${i} ERROR ${e.stack}`); res(); }))); await Promise.all(parts); }
export async function all(plan) { for (const p of plan) { const [what, v, goal] = p.split(":"); try { what === "pair" ? await pairRun(v, Number(goal)) : await breakRun(v); } catch (e) { out(`${what} ${v} ERROR ${e.stack}`); } } out("DONE"); }
if (process.argv[1] === import.meta.filename) { await all(process.argv.slice(2)); process.exit(0); }
