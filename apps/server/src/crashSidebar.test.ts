// @ts-nocheck -- throwaway e2e proof
import * as P from "node:path"; import { it } from "vite-plus/test";
import { cli, out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts"; import { gone, home, off, same, storm, inventory, L, own, shot, use, watch } from "./e2eCrash.ts";
it("sidebar with an emoji project icon", async () => {
  if (!process.env.SKIP_BUILD) { D.os(); D.build(L); }
  const root = D.tmp("side"), ctl = P.join(root, "ctl"), proj = D.gitRepo(P.join(root, "acme")), a = await D.launch(root, { providerInstances: D.acp("", ctl) }, own(root)); let { page } = a;
  try {
    out(`${L} electron ${await watch(a)}`); await a.onboarded(); D.addProject(a.home, proj);
    const start = (n, text = "say hello") => cli(a.home, ["thread", "start", proj, text, "--title", `Task ${n}`, "--provider", "e2e", "--model", "reply-1", "--json"]).then((r) => r.stdout.match(/"threadId":\s*"([^"]+)/)?.[1] ?? (n !== 0 && out(`start ${n}: ${(r.stdout + r.stderr).slice(-300)}`)));
    await D.until(async () => await start(0), 60_000, "first thread");
    await start("icon", "HOLD"); const call = await D.agentCtl(ctl); const list = await call("t3_project_list"); const text = list.result?.content?.[0]?.text ?? "{}", found = JSON.parse(text), projects = found.projects ?? found, id = projects.find?.((x) => JSON.stringify(x).includes("acme"))?.projectId ?? projects.find?.((x) => JSON.stringify(x).includes("acme"))?.id; if (!id) out(`list ${text.slice(0, 500)}`);
    const set = await call("t3_project_update", { projectId: id, projectIcon: { kind: "emoji", emoji: "🚀" } }); out(`${L} icon ${id} ${(set.result?.content?.[0]?.text ?? JSON.stringify(set)).slice(0, 300)}`); await call("END");
    const ids = []; for (let i = 1; i <= 44; i += 4) ids.push(...(await Promise.all([i, i + 1, i + 2, i + 3].map((n) => start(n))))); await home(a); await page.locator("[data-thread-item]").first().waitFor({ timeout: 20_000 });
    await inventory(page, "sidebar"); await shot(page, "sidebar");
    if (L.includes("same")) { await same(a, "sidebar"); return; }
    await storm(a, "[data-thread-item]", Number(process.env.STORM_MS ?? 30_000), async () => { await page.locator("[data-thread-item]").first().waitFor({ timeout: 20_000 }); });
    await off(a, "[data-thread-item]");
    if ((process.env.NO_USE || true)) return;
    const rows = () => page.locator("[data-thread-item]"); let n = 100, busy = 0; const box = async () => await rows().first().evaluate((e) => { let p = e.parentElement; while (p && p.scrollHeight <= p.clientHeight + 4) p = p.parentElement; const r = (p ?? e).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
    const bg = (f) => { if (busy < 3) { busy++; f().finally(() => busy--); } };
    const steps = {
      wheel: async (R) => { await page.mouse.move(...(await box())); await page.mouse.wheel(0, (R(2) ? 1 : -1) * (200 + R(1500))); await sleep(R(120)); },
      click: async (R) => { const v = await rows().evaluateAll((e) => e.map((x) => x.getBoundingClientRect()).filter((r) => r.top > 80 && r.bottom < innerHeight - 60).map((r) => [r.x + 60, r.y + r.height / 2])); if (v.length) await page.mouse.click(...v[R(v.length)]); await sleep(R(200)); },
      newThread: async () => bg(() => start(n++)),
      message: async (R) => { const t = ids[R(ids.length)]; bg(() => cli(a.home, ["thread", "send", t, "one more", "--json"])); },
      tab: async () => page.keyboard.press("Tab"),
      fontSize: async (R) => { await page.evaluate((v) => { document.documentElement.style.fontSize = v; }, `${15 + R(3)}px`); },
      windowSize: async (R) => { await a.app.evaluate(({ BrowserWindow }, w) => { const b = BrowserWindow.getAllWindows()[0]; b.setSize(w, 860); }, 1100 + R(4) * 80); await sleep(80); },
      windowFocus: async () => { await a.app.evaluate(({ BrowserWindow }) => { const b = BrowserWindow.getAllWindows()[0]; b.blur(); b.focus(); }); },
    };
    const total = Number(process.env.USE_MS ?? 60_000), end = Date.now() + total; let seed = 1, crashes = 0;
    while (Date.now() < end) {
      const r = await use(a, Math.min(end - Date.now(), 60_000), seed++, steps); out(`${L} USE ${JSON.stringify(r)}`); if (!r.crashed) break;
      crashes++; await sleep(3000); page = a.app.windows().find((w) => !w.isClosed()) ?? page; if (!(await page.evaluate(() => 1).catch(() => 0))) { out(`${L} page handle is dead after the crash, stop here`); break; }
    }
    out(`${L} RESULT sidebar crashes ${crashes}, all ${JSON.stringify(await gone(a))}`); if (!crashes) await shot(page, "after");
  } finally { await a.close(); }
}, 900_000);
