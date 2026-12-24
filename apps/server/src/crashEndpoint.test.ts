// @ts-nocheck -- throwaway e2e proof
import * as FS from "node:fs"; import * as P from "node:path"; import { it } from "vite-plus/test";
import { cli, out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts"; import { gone, home, off, same, storm, inventory, L, own, shot, watch } from "./e2eCrash.ts";
it("sidebar with a custom endpoint tile", async () => {
  D.os(); D.build(L); const root = D.tmp("endp"), proj = D.gitRepo(P.join(root, "acme"));
  const gen = { "my-endpoint": { kind: "openaiCompatible", label: "Acme Endpoint", baseUrl: "http://127.0.0.1:9/v1" } };
  const base = { providerInstances: D.acp("", ""), textGenerators: gen };
  let a = await D.launch(root, base, own(root));
  const rows = (p) => p.locator("[data-thread-item]").first().waitFor({ timeout: 20_000 });
  const tiles = (p) => p.evaluate(() => document.querySelectorAll('[data-thread-item] span[class~="@container"]').length);
  try {
    await watch(a); await a.onboarded(); D.addProject(a.home, proj);
    const start = (n, prov = "e2e") => cli(a.home, ["thread", "start", proj, "say hello", "--title", `Task ${n}`, "--provider", prov, "--model", "reply-1", "--json"]);
    await D.until(async () => (await start(0)).stdout.includes("threadId"), 60_000, "first thread");
    const r = await start("endpoint", "my-endpoint"); out(`${L} thread on the real custom endpoint: exit ${r.code} ${(r.stdout + r.stderr).replace(/\s+/g, " ").slice(-300)}`);
    for (let i = 1; i <= 44; i += 4) await Promise.all([i, i + 1, i + 2, i + 3].map((n) => start(n)));
    await home(a); await rows(a.page); out(`${L} NORMAL config with an endpoint: endpoint tiles in rows ${await tiles(a.page)}`); await inventory(a.page, "normal"); await shot(a.page, "endpoint-normal");
  } finally { await a.close(); }
  // Hand-edited settings: the same threads now belong to an instance whose driver is the endpoint kind.
  a = await D.launch(root, { ...base, providerInstances: { e2e: { ...base.providerInstances.e2e, driver: "openaiCompatible", displayName: "Acme Endpoint" } } }, own(root));
  try {
    out(`${L} electron ${await watch(a)}`); await a.onboarded(); await home(a); await rows(a.page); out(`${L} FORCED: endpoint tiles in rows ${await tiles(a.page)}`);
    await inventory(a.page, "forced"); if (L.includes("same")) { await same(a, "endpoint-forced"); return; }
    await storm(a, "[data-thread-item]", Number(process.env.STORM_MS ?? 30_000), async () => { await rows(a.page); });
    await off(a, "[data-thread-item]"); out(`${L} RESULT crashes ${JSON.stringify(await gone(a))}`);
  } finally { await a.close(); }
}, 400_000);
