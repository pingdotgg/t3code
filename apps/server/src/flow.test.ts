// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process"; import * as FS from "node:fs"; import * as P from "node:path"; import { it } from "vite-plus/test";
import { out, sleep, freePort } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts"; import * as K from "./e2eKit.ts"; import * as W from "./e2eWs.ts"; import * as F from "./e2eFlow.ts";
const L = K.LABEL, PART = L.split("-")[1], T0 = Date.now(), log = (s) => out(`${L} ${((Date.now() - T0) / 1000).toFixed(0)}s ${s}`);
it("workflow steps cut off in the Windows desktop app", async () => {
  D.os(); W.dropGitEnv(); D.build(L); FS.mkdirSync(F.LAB, { recursive: true }); const root = K.tmp("flow"), home = P.join(root, "home"); let a;
  const up = async () => { a = await D.launch(root, F.settings()); a.page.setDefaultTimeout(12_000); await K.size(a, 1280, 820); a.server = a.state().pid; a.since = Date.now(); return a; };
  const ended = async (how) => { const app = a.app.process(), pid = a.state().pid, t = Date.now(), gone = new Promise((r) => app.once("exit", r)); await how(); await Promise.race([gone, sleep(20_000)]); await K.until(() => !F.alive(pid), 10_000); log(`app ended after ${Date.now() - t} ms (exit ${app.exitCode}), its server gone ${!F.alive(pid)}, had been up ${Math.round((t - a.since) / 1000)} s | ${F.state(home)}`); await sleep(1500); };
  const quit = () => ended(() => a.app.evaluate(({ app }) => { setTimeout(() => app.quit(), 50); }));
  const close = () => ended(() => a.app.evaluate(({ BrowserWindow }) => { setTimeout(() => BrowserWindow.getAllWindows().forEach((w) => w.close()), 50); }));
  const step = (n, k, ms = 30_000) => K.until(() => F.tries(n) >= k, ms, `${n} try ${k}`);
  const show = async (n, name) => { await F.openRun(a.page, a.environmentId, home, n); await K.shot(a.page, name); return (await F.words(a.page)); };
  const finish = async (n) => { FS.writeFileSync(F.GO, ""); const ok = await K.until(() => F.row(home, n).status === "completed", 30_000); log(`RESULT ${n} after its work was let through: ${F.row(home, n).status}${ok ? "" : " NOT COMPLETED"} | ${F.state(home)}`); };
  try {
    F.write(P.join(home, "workflows"), ["late-throw", "nightly-report", "approve", "tidy"]); await up(); await a.onboarded(); await F.past(a.page);
    if (PART === "quit") {
      await F.start(home, "nightly-report"); await F.start(home, "approve"); await step("collect", 1); log(`first start, step running | ${F.state(home)}`);
      await quit(); await up(); await step("collect", 2); await sleep(1500); log(`RESULT quit once in the step, opened again: ${F.state(home)}`); await show("nightly-report", "quit-once");
      await close(); await up(); await sleep(6000); log(`RESULT quit twice, each within two minutes: ${F.state(home)} | ${F.row(home, "nightly-report").detail ?? ""}`); log(`screen ${await show("nightly-report", "quit-twice")}`);
      if (F.row(home, "nightly-report").status === "paused") { await F.resume(a.page); await step("collect", 3); await sleep(1500); log(`RESULT Resume pressed: ${F.state(home)}`); }
      await finish("nightly-report"); await show("nightly-report", "quit-done"); await quit(); await up(); await sleep(4000); log(`after one more restart: ${F.state(home)}`);
    }
    if (PART === "late") {
      await F.start(home, "nightly-report"); await step("collect", 1); await quit(); await up(); await step("collect", 2); log(`start 2 after an early quit | ${F.state(home)}`);
      await sleep(Math.max(0, 126_000 - (Date.now() - a.since))); log(`up for more than two minutes | ${F.state(home)}`); await quit(); await up(); await step("collect", 3); log(`RESULT start 3 after a late quit: ${F.state(home)}`);
      await quit(); await up(); await step("collect", 4); await sleep(3000); log(`RESULT start 4, one early quit since: ${F.state(home)}`); await finish("nightly-report");
    }
    if (PART === "crash") {
      await F.start(home, "nightly-report"); await F.start(home, "approve"); await step("collect", 1); log(`before the bad script | ${F.state(home)}`); const pids = new Set([a.state().pid]), t = Date.now(); const watch = setInterval(() => { try { pids.add(a.state().pid); } catch {} }, 100);
      CP.spawn(process.execPath, [P.join(D.server, "src/bin.ts"), "workflow", "start", "late-throw", "--input", "{}", "--key", "late-throw", "--base-dir", home], { env: D.cleanEnv(), cwd: root, stdio: "ignore" }); await step("read", 1, 40_000);
      const held = await K.until(() => F.row(home, "late-throw")?.status === "paused", 45_000); log(`${held ? `late-throw paused ${((Date.now() - t) / 1000).toFixed(0)} s after it was sent` : "late-throw NOT paused after 45 s"} | servers so far ${pids.size} | ${F.state(home)}`); await K.shot(a.page, "crash-app"); await sleep(12_000); const n = F.tries("read"), s = pids.size; await sleep(12_000); clearInterval(watch);
      let ok = false; try { ok = (await fetch(`${a.state().origin}/.well-known/t3/environment`)).ok; } catch {} log(`RESULT the bad script: tries ${F.tries("read")} (in the last 12 s ${F.tries("read") - n}), servers started ${pids.size} (last 12 s ${pids.size - s}), server answers ${ok} | ${F.state(home)}`);
      if (held) { await a.page.reload(); await sleep(4000); log(`screen ${await show("late-throw", "crash-bad")}`); await show("nightly-report", "crash-healthy"); await F.start(home, "tidy"); await K.until(() => F.row(home, "tidy").status === "completed", 15_000); log(`RESULT a new run beside them: ${F.state(home)}`);
        await F.resume(a.page); await step("collect", 1 + F.tries("collect"), 1).catch(() => {}); await sleep(3000); await finish("nightly-report");
        const k = F.tries("read"); await F.openRun(a.page, a.environmentId, home, "late-throw"); await F.resume(a.page); await K.until(() => F.tries("read") > k, 20_000, "bad script again"); await K.until(() => F.row(home, "late-throw").status === "paused", 60_000); await sleep(8000); log(`RESULT bad run resumed: ${F.tries("read") - k} more tries, ${F.state(home)}`);
        const c = D.deskCli(home, ["workflow", "cancel", F.row(home, "late-throw").id, "--reason", "broken"]); await sleep(3000); log(`RESULT cancelled: exit ${c.status}, ${F.state(home)}`); await a.page.reload(); await sleep(3500); await show("late-throw", "crash-cancelled"); }
      else { await a.page.evaluate(() => { location.hash = "#/workflows"; }); await sleep(6000); await K.shot(a.page, "crash-loop"); log(`screen ${await F.words(a.page)}`); }
    }
  } catch (e) { log(`STOPPED ${String(e.stack ?? e).slice(0, 1200)}`); try { log(`state ${F.state(home)} | log ${a.log().slice(-600)}`); await K.shot(a.page, "stopped"); } catch {} } finally { D.killTree(a); }
  if (PART === "restart") {
    // The app's own restart from Settings. Opened over a fixed debugging port, which its next process keeps.
    const home = P.join(root, "home2"); FS.mkdirSync(P.join(home, "userdata"), { recursive: true }); FS.writeFileSync(P.join(home, "userdata/settings.json"), JSON.stringify(F.settings())); F.write(P.join(home, "workflows"), ["nightly-report"]); const port = await freePort(), rt = P.join(home, "userdata/server-runtime.json"), pid = () => { try { return JSON.parse(FS.readFileSync(rt, "utf8")).pid; } catch { return 0; } }; FS.rmSync(F.TRIES, { force: true }); await sleep(2000); FS.rmSync(rt, { force: true });
    const c = CP.spawn(D.electronExe(), [`--remote-debugging-port=${port}`, "dist-electron/main.cjs"], { cwd: D.desktop, env: D.cleanEnv({ T3CODE_HOME: home, T3CODE_DISABLE_AUTO_UPDATE: "true" }), stdio: "ignore", detached: true });
    const attach = async () => { const b = await K.until(async () => { try { return await D.pw().chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5000 }); } catch { return null; } }, 90_000, "debugging port"); const page = await K.until(async () => { for (const p of b.contexts().flatMap((x) => x.pages())) if (await p.evaluate(() => !!window.desktopBridge).catch(() => false)) return p; }, 60_000, "window"); page.setDefaultTimeout(12_000); await K.until(() => pid() && F.alive(pid()), 60_000, "server"); await sleep(3000); return { b, page }; };
    let x; try {
      x = await attach(); await D.client(x.page, {}); await x.page.reload(); await sleep(3000); await F.past(x.page); await F.start(home, "nightly-report"); await step("collect", 1); log(`step running | ${F.state(home)}`); const env = (await (await fetch(`${JSON.parse(FS.readFileSync(rt, "utf8")).origin}/.well-known/t3/environment`)).json()).environmentId;
      for (const [name, button] of [["Restart and enable", 2], ["Restart and disable", 3]]) { const was = pid(), k = F.tries("collect"), t = Date.now(); await x.page.evaluate(() => { location.hash = "#/settings/access"; }); await sleep(2500); const list = x.page.getByText("List", { exact: true }).filter({ visible: true }).first(); if (await list.isVisible().catch(() => false)) { await list.click(); await sleep(800); }
        const sw = x.page.getByRole("switch", { name: "Enable network access" }).first(); if (!(await sw.isVisible().catch(() => false))) log(`no switch: ${await F.words(x.page)}`); await sw.click(); const ok = x.page.getByRole("button", { name, exact: true }); await ok.waitFor(); await K.shot(x.page, `restart-${button}-dialog`); await ok.click(); await K.until(() => pid() && pid() !== was && F.alive(pid()), 60_000, "new server"); await x.b.close().catch(() => {}); x = await attach(); await sleep(4000); log(`RESULT "${name}" in the step: new server after ${Date.now() - t} ms, step tries ${k} -> ${F.tries("collect")} | ${F.state(home)}`); }
      await F.openRun(x.page, env, home, "nightly-report"); await K.shot(x.page, "restart-after"); if (F.row(home, "nightly-report").status === "paused") { await F.resume(x.page); await sleep(3000); log(`Resume pressed: ${F.state(home)}`); } await finish2();
      async function finish2() { FS.writeFileSync(F.GO, ""); await K.until(() => F.row(home, "nightly-report").status === "completed", 30_000); log(`RESULT let through: ${F.state(home)}`); }
    } catch (e) { log(`STOPPED restart ${String(e.stack ?? e).slice(0, 900)} | ${F.state(home)}`); await K.shot(x.page, "restart-stopped").catch(() => {}); } finally { const p = CP.spawnSync("powershell", ["-NoProfile", "-Command", `(Get-NetTCPConnection -LocalPort ${port} -State Listen).OwningProcess`], { encoding: "utf8" }).stdout.trim().split(/\s+/)[0]; if (p) CP.spawnSync("taskkill", ["/pid", p, "/T", "/F"]); }
  }
  log("done");
}, 1_200_000);
