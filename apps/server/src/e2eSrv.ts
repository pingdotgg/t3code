// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process";
import * as FS from "node:fs";
import * as Net from "node:net";
import * as P from "node:path";
export const put = (t) => { for (let i = 0; ; i++) { try { FS.writeSync(1, t); return; } catch (e) { if (e.code !== "EAGAIN" || i > 400) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); } } };
export const out = (s) => put(`E2E ${s}\n`);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const binTs = P.join(import.meta.dirname, "bin.ts");
const clean = (extra) => {
  const env = { ...process.env, T3CODE_TELEMETRY_ENABLED: "0", DO_NOT_TRACK: "1", ...extra };
  for (const k of ["VITEST", "NODE_ENV", "T3CODE_PORT", "T3CODE_HOST", "T3CODE_HOME", "NODE_OPTIONS"]) if (!(k in extra)) delete env[k];
  return env;
};
export const freePort = () => new Promise((res) => { const s = Net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
export async function startServer(home, extra = {}, args = []) {
  const port = await freePort();
  const statePath = P.join(home, "userdata", "server-runtime.json");
  FS.rmSync(statePath, { force: true });
  let text = "";
  const child = CP.spawn(process.execPath, [binTs, "--base-dir", home, "--host", "127.0.0.1", "--port", String(port), "--no-browser", "--log-level", "info", ...args], { env: clean(extra), stdio: ["ignore", "pipe", "pipe"], cwd: P.dirname(home) });
  child.stdout.on("data", (d) => (text += d)); child.stderr.on("data", (d) => (text += d));
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (child.exitCode !== null || i > 480) throw new Error(`server did not start: ${text.slice(-4000)}`);
    if (FS.existsSync(statePath)) { try { if ((await fetch(`${origin}/.well-known/t3/environment`)).ok) break; } catch {} }
    await sleep(250);
  }
  return { child, origin, port, text: () => text, stop: async () => {
    if (child.exitCode !== null) return;
    const gone = new Promise((r) => child.once("exit", r));
    CP.spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
    await gone; await sleep(500);
  } };
}
export function cli(home, args, extra = {}, timeout = 180_000) {
  return new Promise((res) => {
    const t = performance.now();
    const c = CP.spawn(process.execPath, [...(extra.PRELOAD ? ["--import", extra.PRELOAD] : []), binTs, ...args, "--base-dir", home], { env: clean(extra), cwd: P.dirname(home), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = ""; c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => c.kill(), timeout);
    c.on("exit", (code) => { clearTimeout(timer); res({ code, stdout, stderr, ms: Math.round(performance.now() - t) }); });
  });
}
