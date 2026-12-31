// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process"; import * as FS from "node:fs"; import * as OS from "node:os"; import * as P from "node:path";
import { freePort, out as raw, sleep, startServer } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts";
const T0 = Date.now(), win = process.platform === "win32", mac = process.platform === "darwin"; export const MODE = process.env.E2E_MODE ?? "desktop";
export const out = (s) => raw(`${D.LABEL} ${MODE} ${((Date.now() - T0) / 1000).toFixed(1)}s ${s}`);
export const kill = (c) => { if (win) CP.spawnSync("taskkill", ["/pid", String(c.pid), "/T", "/F"]); else try { process.kill(-c.pid, "SIGKILL"); } catch {} };
const PARTS = { ps: "pwsh,pwsh-terminal,pwsh-watched,pwsh-late", sh: "bash,bash-terminal,zsh,zsh-terminal", near: "near", off: "silent,offline" }, PICK = process.env.E2E_CASE || PARTS[D.LABEL.split("-")[1]];
export const wants = (n) => !PICK || PICK.split(",").includes(n);
export const build = () => { if (process.env.E2E_BUILT !== "1" && MODE !== "server") D.build(D.LABEL); };
/** The real app over its own debugging port: unpackaged by default, E2E_EXE for a package. MODE=server is the plain server. */
export async function start(root, settings, extra = {}) {
  const home = P.join(root, "home"), ud = P.join(home, "userdata"), runtime = P.join(ud, "server-runtime.json"); FS.mkdirSync(ud, { recursive: true }); FS.writeFileSync(P.join(ud, "settings.json"), JSON.stringify(settings)); FS.rmSync(runtime, { force: true });
  if (MODE === "server") { const s = await startServer(home, extra); return { home, origin: s.origin, log: s.text, close: async () => { try { process.kill(s.child.pid, "SIGKILL"); } catch {} await sleep(800); } }; }
  const exe = MODE === "packaged" ? process.env.E2E_EXE : D.electronExe(), main = JSON.parse(FS.readFileSync(P.join(D.desktop, "package.json"), "utf8")).main;
  for (const d of ["roaming", "local", "user"]) FS.mkdirSync(P.join(root, d), { recursive: true });
  const args = ["--remote-debugging-port=0", ...(mac ? ["--use-mock-keychain"] : win ? [] : ["--no-sandbox", `--password-store=${process.env.E2E_STORE ?? "basic"}`]), ...(MODE === "packaged" ? [] : [main])];
  const env = D.cleanEnv({ T3CODE_HOME: home, T3CODE_PORT: String(await freePort()), T3CODE_DISABLE_AUTO_UPDATE: "true", ...(win ? { APPDATA: P.join(root, "roaming"), LOCALAPPDATA: P.join(root, "local") } : mac ? {} : { HOME: P.join(root, "user"), XDG_CONFIG_HOME: P.join(root, "user", ".config"), APPIMAGE_EXTRACT_AND_RUN: "1" }), ...extra });
  let log = ""; const c = CP.spawn(exe, args, { cwd: MODE === "packaged" ? P.dirname(exe) : D.desktop, env, detached: !win, stdio: ["ignore", "pipe", "pipe"] }); c.stdout.on("data", (d) => (log += d)); c.stderr.on("data", (d) => (log += d));
  const ws = await D.until(() => /DevTools listening on (ws:\S+)/.exec(log)?.[1], 90_000, "debugging port"), b = await D.pw().chromium.connectOverCDP(ws);
  const find = () => D.until(async () => { for (const p of b.contexts().flatMap((x) => x.pages())) try { if (await p.evaluate(() => !!window.desktopBridge && !!document.querySelector("#root, main"))) return p; } catch {} }, 90_000, `window ${log.slice(-600)}`);
  let page = await find(); await D.until(() => FS.existsSync(runtime), 120_000, `backend ${log.slice(-800)}`); await sleep(1500);
  const origin = JSON.parse(FS.readFileSync(runtime, "utf8")).origin, { environmentId } = await (await fetch(`${origin}/.well-known/t3/environment`)).json();
  await D.client(page, {}); await page.reload(); await sleep(3000); for (const n of ["Start without an agent", "Start"]) { const x = page.getByRole("button", { name: n, exact: true }).first(); if (await x.isVisible().catch(() => false)) { await x.click(); await sleep(1500); } }
  const targets = async () => (await (await fetch(`http://127.0.0.1:${new URL(ws).port}/json/list`)).json()).map((t) => ({ type: t.type, url: t.url }));
  return { home, origin, environmentId, page, targets, log: () => log, go: async (h) => { await page.evaluate((h) => { location.hash = h; }, h); await sleep(1500); }, close: async () => { await Promise.race([b.close().catch(() => {}), sleep(5000)]); kill(c); await sleep(1500); } };
}
export const guard = async (name, f) => { try { await f(); } catch (e) { out(`STOPPED ${name}: ${String(e.stack ?? e).slice(0, 1100).replace(/\n/g, " / ")}`); } };
