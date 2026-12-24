// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process"; import * as FS from "node:fs"; import * as P from "node:path"; import { it } from "vite-plus/test";
import { out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts"; import * as K from "./e2eKit.ts"; import * as M from "./e2eMore.ts"; import * as W from "./e2eWs.ts"; import { storm, inventory } from "./e2eCrash.ts";
import { nsis } from "./e2ePack.ts";
const L = D.LABEL;
it("sidebar rows in the app installed by its own installer", async () => {
  D.os(); W.dropGitEnv(); D.build(L); const root = D.tmp("packed"), proj = D.gitRepo(P.join(root, "acme"));
  const { exe, setup } = nsis("0.9.1"); out(`${L} installed from ${P.basename(setup)}, ${Math.round(FS.statSync(setup).size / 1e6)} MB, app ${exe}`); const dir = P.dirname(exe);
  const home = P.join(root, "home"), ud = P.join(home, "userdata"), rt = P.join(ud, "server-runtime.json"); FS.mkdirSync(ud, { recursive: true }); FS.writeFileSync(P.join(ud, "settings.json"), JSON.stringify({ providerInstances: D.acp("", "") }));
  let log = ""; const c = CP.spawn(exe, ["--remote-debugging-port=0"], { cwd: dir, env: D.cleanEnv({ T3CODE_HOME: home, T3CODE_DESKTOP_USER_DATA_DIR: P.join(root, "ud"), T3CODE_DISABLE_AUTO_UPDATE: "true" }) }); c.stdout.on("data", (d) => (log += d)); c.stderr.on("data", (d) => (log += d));
  try {
    const url = await K.until(() => /DevTools listening on (ws:\S+)/.exec(log)?.[1], 90_000, "debugging port"), b = await D.pw().chromium.connectOverCDP(url), page = await K.until(() => b.contexts()[0]?.pages()[0], 60_000, "window"); const GONE = []; page.on("crash", () => GONE.push("crash"));
    await K.until(() => FS.existsSync(rt), 120_000, "backend"); await page.waitForFunction(() => !!window.desktopBridge); await sleep(1500); const state = () => JSON.parse(FS.readFileSync(rt, "utf8")); out(`${L} ${await page.evaluate(() => navigator.userAgent.match(/Electron\S+/)?.[0])}, page ${page.url().split("/").slice(0, 3).join("/")}`);
    await D.client(page, {}); await page.reload(); await sleep(3000); D.addProject(home, proj); const ws = await W.connect(home, state().origin), pid = W.projectId(home, proj); await ws.call("projects.mutate", { type: "project.update", commandId: W.uid(), projectId: pid, projectIcon: { kind: "emoji", emoji: "🚀" } });
    await D.thread(home, proj, "say hello", "Task 0"); for (let i = 1; i <= 44; i += 4) await Promise.all([0, 1, 2, 3].map((k) => M.thread(home, [proj, "say hello", "--title", `Task ${i + k}`, "--provider", "e2e", "--model", "reply-1"])));
    const rows = () => page.locator("[data-thread-item]").first().waitFor({ timeout: 20_000 }); await page.evaluate(() => { location.hash = "#/"; }); await rows(); await sleep(1500); await inventory(page, "packaged sidebar"); await D.shot(page, "packaged");
    const a = { page, app: { evaluate: async () => GONE } }; await storm(a, "[data-thread-item]", 30_000, async () => { throw new Error("first crash is enough"); }); out(`${L} RESULT packaged crashes ${GONE.length}`); if (!GONE.length) await D.shot(page, "packaged-after"); ws.close();
  } catch (e) { out(`${L} STOPPED ${String(e.stack ?? e).slice(0, 900)} ${log.slice(-500)}`); } finally { CP.spawnSync("taskkill", ["/pid", String(c.pid), "/T", "/F"]); }
}, 1_200_000);
