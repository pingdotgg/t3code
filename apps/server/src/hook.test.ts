// @ts-nocheck -- throwaway e2e proof
import * as FS from "node:fs"; import * as P from "node:path"; import { it } from "vite-plus/test";
import { out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts"; import * as K from "./e2eKit.ts"; import * as W from "./e2eWs.ts"; import { fetches, summary, repos, advance, behind, until, fsck, leftovers } from "./e2eFetch.ts";
const L = K.LABEL;
it("background fetches of the Windows desktop app", async () => {
  D.os(); W.dropGitEnv(); D.build(L); const root = K.tmp("hook é'q "), trace = P.join(root, "trace"); FS.mkdirSync(trace); const list = repos(root, 3); let a = await D.launch(root, { automaticGitFetchInterval: 5000, providerInstances: D.acp() }, { GIT_TRACE2_EVENT: trace }); let { page } = a; page.setDefaultTimeout(12_000);
  const top = P.join(a.home, "userdata", "fetch-hooks"), shared = () => (FS.existsSync(top) ? FS.readdirSync(top).length : 0), report = async (name) => { const s = summary(fetches(trace)); out(`${L} RESULT ${name}: ${JSON.stringify(s)}, shared hook folders ${shared()}, clones behind ${list.filter((r) => behind(r)).length}`); };
  try {
    for (const r of list) K.must(a.home, ["project", "add", r.work]); await a.onboarded(); await K.size(a, 1280, 820); for (const n of ["Start without an agent", "Start"]) { const b = page.getByRole("button", { name: n, exact: true }).filter({ visible: true }).first(); if ((await b.count()) && (await b.isEnabled())) { await b.click(); await sleep(2000); } }
    const ids = []; for (const [i, r] of list.entries()) ids.push(await D.thread(a.home, r.work, "hello", `Clone ${i}`)); await sleep(3000);
    const round = async (n) => { for (let i = 0; i < n; i++) for (const [k, r] of list.entries()) { advance(r); await page.bringToFront(); await a.go(`#/${a.environmentId}/${ids[k]}`); if (!(await until(() => !behind(r), 45_000))) out(`${L} clone ${k} not caught up in 45 s`); } };
    await round(5); await report("fifteen pushes to three clones, each opened in the app"); await K.shot(page, "app"); await a.close(); await sleep(2000); a = await D.launch(root, null, { GIT_TRACE2_EVENT: trace }); page = a.page; page.setDefaultTimeout(12_000); await round(2); await report("after a restart of the app and six more"); out(`${L} fsck bad ${fsck(list)}, private folders left ${leftovers(list)}`);
  } catch (e) { out(`${L} STOPPED ${String(e.stack ?? e).slice(0, 900)}`); await K.shot(page, "stopped").catch(() => {}); } finally { await a.close(); } out(`${L} done`);
}, 900_000);
