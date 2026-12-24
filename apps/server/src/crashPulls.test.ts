// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process"; import * as FS from "node:fs"; import * as P from "node:path"; import { it } from "vite-plus/test";
import { freePort, out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts"; import { gone, home, off, same, storm, inventory, L, own, shot, use, watch } from "./e2eCrash.ts";
const get = async (url, f) => { const r = await fetch(url); if (!r.ok) throw new Error(`${r.status} ${url}`); FS.writeFileSync(f, Buffer.from(await r.arrayBuffer())); FS.chmodSync(f, 0o755); };
const mac = true, HOST = "gitea.test";
it("pull request list, real Gitea", async () => {
  for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
  if (!process.env.SKIP_BUILD) { D.os(); D.build(L); }
  const root = D.tmp("pulls"), g = P.join(root, "gitea"), bin = P.join(root, "gt"), roam = P.join(root, "roaming"), gx = P.join(g, "gitea.exe"), gt = P.join(bin, "gt.exe"); for (const d of [P.join(g, "custom", "conf"), bin, roam]) FS.mkdirSync(d, { recursive: true });
  await Promise.all([get(`https://dl.gitea.com/gitea/1.25.3/gitea-1.25.3-windows-4.0-amd64.exe`, gx), get(`https://dl.gitea.com/gitea-cli/2.3.0/gitea-cli-2.3.0-windows-amd64.exe`, gt)]);
  FS.appendFileSync("C:\\Windows\\System32\\drivers\\etc\\hosts", `\r\n127.0.0.1 ${HOST}\r\n`);
  const port = await freePort(), web = `http://${HOST}:${port}`, ini = P.join(g, "custom", "conf", "app.ini"), genv = { ...process.env, GITEA_WORK_DIR: g };
  FS.writeFileSync(ini, `RUN_MODE = prod\n[server]\nHTTP_ADDR = 127.0.0.1\nHTTP_PORT = ${port}\nROOT_URL = ${web}/\nDISABLE_SSH = true\nOFFLINE_MODE = true\n[database]\nDB_TYPE = sqlite3\nPATH = ${P.join(g, "g.db")}\n[security]\nINSTALL_LOCK = true\n[log]\nLEVEL = Warn\n`);
  const tea = (...x) => D.sh(gx, [...x, "--config", ini], { env: genv, cwd: g }); tea("migrate"); tea("admin", "user", "create", "--admin", "--username", "demo", "--password", "Placeholder-123", "--email", "demo@example.com", "--must-change-password=false");
  const T = tea("admin", "user", "generate-access-token", "--username", "demo", "--token-name", "e2e", "--scopes", "all", "--raw").trim().split(/\s+/).pop();
  const gp = CP.spawn(gx, ["web", "--config", ini], { env: genv, cwd: g, stdio: "ignore" });
  const call = async (m, path, body) => { const r = await fetch(`${web}/api/v1/${path}`, { method: m, headers: { authorization: `token ${T}`, "content-type": "application/json" }, body: body && JSON.stringify(body) }); const t = await r.text(); if (!r.ok) throw new Error(`${m} ${path} ${r.status} ${t.slice(0, 200)}`); return t ? JSON.parse(t) : null; };
  let a;
  try {
    await D.until(async () => { try { return (await fetch(`${web}/api/v1/version`)).ok; } catch { return false; } }, 60_000, "gitea");
    await call("POST", "user/repos", { name: "shop", auto_init: true, default_branch: "main" });
    for (let i = 1; i <= 45; i++) { await call("POST", `repos/demo/shop/contents/f${i}.txt`, { content: Buffer.from(`${i}`).toString("base64"), message: `Change ${i}`, branch: "main", new_branch: `b${i}` }); await call("POST", `repos/demo/shop/pulls`, { title: `${["Fix the cart total", "Dedupe stock rows", "Keep the address"][i % 3]} ${i}`, head: `b${i}`, base: "main" }); }
    out("gitea is filled"); const dir = P.join(root, "work"); FS.mkdirSync(dir); D.sh("git", ["clone", "-q", `${web}/demo/shop.git`, P.join(dir, "shop")], { cwd: dir });
    const env = { XDG_CONFIG_HOME: roam, PATH: `${bin};${process.env.PATH}`, APPDATA: roam, LOCALAPPDATA: roam, ...own(root) }; const login = CP.spawnSync(gt, ["auth", "login", "--host", web, "--with-token", "--credential-store", "file", "--yes"], { input: T + "\n", encoding: "utf8", timeout: 40_000, env: D.cleanEnv(env) }); out(`gt login ${login.status}`);
    a = await D.launch(root, {}, env); let { page } = a; page.setDefaultTimeout(8000); out(`${L} electron ${await watch(a)}`); D.addProject(a.home, P.join(dir, "shop")); await a.onboarded(); await home(a);
    const rows = () => page.locator("[data-pull-request-key]"); const open = async () => { await a.go("#/pull-requests"); await rows().first().waitFor({ timeout: 45_000 }); await sleep(2000); };
    await open(); out(`${L} rows ${await rows().count()}`); await inventory(page, "pull requests"); await shot(page, "pulls");
    if (L.includes("same")) { await same(a, "pulls"); return; }
    for (const [n, h] of [["pull request open", ""], ["issues", "#/issues"], ["settings", "#/settings/general"], ["project settings", "#/settings/projects"]]) { try { if (h) await a.go(h); else await rows().first().click(); await sleep(3000); await inventory(page, n); } catch (e) { out(`${L} ${n}: ${String(e).slice(0, 150)}`); } } await open();
    await storm(a, "[data-pull-request-key]", Number(process.env.STORM_MS ?? 30_000), open);
    await off(a, "[data-pull-request-key]");
    if ((process.env.NO_USE || true)) return;
    const search = () => page.getByPlaceholder("Search pull requests, or label:bug").filter({ visible: true }).first();
    const box = async () => await rows().first().evaluate((e) => { let p = e.parentElement; while (p && p.scrollHeight <= p.clientHeight + 4) p = p.parentElement; const r = (p ?? e).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
    const steps = {
      wheel: async (R) => { await page.mouse.move(...(await box())); await page.mouse.wheel(0, (R(2) ? 1 : -1) * (200 + R(1500))); await sleep(R(120)); },
      click: async (R) => { const v = await rows().evaluateAll((e) => e.map((x) => x.getBoundingClientRect()).filter((r) => r.top > 140 && r.bottom < innerHeight - 20).map((r) => [r.x + 90, r.y + 16])); if (v.length) await page.mouse.click(...v[R(v.length)]); await sleep(R(250)); },
      search: async (R) => { await search().fill(["", "cart", "stock", "address", ""][R(5)]); await sleep(300 + R(300)); },
      tab: async () => page.keyboard.press("Tab"),
      windowSize: async (R) => { await a.app.evaluate(({ BrowserWindow }, w) => { BrowserWindow.getAllWindows()[0].setSize(w, 860); }, 900 + R(6) * 90); await sleep(80); },
      windowFocus: async () => { await a.app.evaluate(({ BrowserWindow }) => { const b = BrowserWindow.getAllWindows()[0]; b.blur(); b.focus(); }); },
      back: async () => { if (!(await rows().count())) await open(); },
    };
    const r = await use(a, Number(process.env.USE_MS ?? 60_000), 1, steps); out(`${L} USE ${JSON.stringify(r)}`); out(`${L} RESULT pulls crashes ${(await gone(a)).length}, all ${JSON.stringify(await gone(a))}`); if (!r.crashed) await shot(page, "pulls-after");
  } finally { await a?.close(); CP.spawnSync("taskkill", ["/pid", String(gp.pid), "/T", "/F"]); }
}, 900_000);
