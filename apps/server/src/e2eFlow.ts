// @ts-nocheck -- throwaway e2e proof
import * as FS from "node:fs"; import * as P from "node:path"; import * as CP from "node:child_process";
import { out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts"; import * as K from "./e2eKit.ts"; import * as M from "./e2eMore.ts";
export const LAB = "C:\\lab", TRIES = "C:/lab/tries", GO = "C:/lab/go";
const wf = (name, body, tries, go) => `const { workflow, step, ask, title } = T3;
import { appendFileSync, existsSync } from "node:fs";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (n, f) => step(n, { returns: Schema.Unknown }, Effect.tryPromise({ try: () => { appendFileSync("${tries}", n + " " + Date.now() + " " + process.pid + "\\n"); return f(); }, catch: (e) => e }));
const held = async () => { while (!existsSync("${go}")) await wait(100); return "all rows collected"; };
export default workflow("${name}", { version: 1, payload: Schema.Struct({}) }, Effect.fn(function* () {
${body}
}));
`;
export const files = (tries = TRIES, go = GO) => ({
  "late-throw": wf("late-throw", 'yield* title("late-throw"); yield* run("read", () => new Promise((resolve) => { setTimeout(() => resolve(JSON.parse("not json")), 100); }));', tries, go),
  "nightly-report": wf("nightly-report", 'yield* title("nightly-report"); yield* run("open", async () => 1); yield* run("collect", held); yield* run("send", async () => "sent");', tries, go),
  "approve": wf("approve", 'yield* title("approve"); yield* ask("ship", { title: "Ship it?", choices: ["Ship", "Hold"] });', tries, go),
  "tidy": wf("tidy", 'yield* title("tidy"); yield* run("tidy", async () => 1);', tries, go),
});
export const write = (dir, names, x = files()) => { FS.mkdirSync(dir, { recursive: true }); for (const n of names) FS.writeFileSync(P.join(dir, `${n}.ts`), x[n]); };
export const tries = (n) => (FS.existsSync(TRIES) ? FS.readFileSync(TRIES, "utf8").split("\n").filter((l) => l.startsWith(n + " ")).length : 0);
const q = (home, sql, ...a) => { for (let i = 0; ; i++) try { return M.db(home)(sql, ...a); } catch (e) { if (i > 10) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); } };
export const row = (home, n) => q(home, "select run_id id, status, held, detail from workflow_runs where workflow = ? order by started_at desc", n)[0];
export const count = (home) => q(home, "select count from workflow_marks where run_id = '' and name = 'engine/starts'")[0]?.count ?? 0;
export const state = (home, names = ["late-throw", "nightly-report", "approve", "tidy"]) => `early starts in a row ${count(home)} | ${names.map((n) => { const r = row(home, n); return r && `${n}: ${r.status}${r.held ? " (held)" : ""}`; }).filter(Boolean).join(", ")} | tries read ${tries("read")}, collect ${tries("collect")}`;
export const start = async (home, n) => { let r; for (let i = 0; i < 25; i++) { r = D.deskCli(home, ["workflow", "start", n, "--input", "{}", "--key", n]); if (r.status === 0) return; await sleep(800); } throw new Error(`workflow start ${n}: ${r.stdout}${r.stderr}`); };
export const settings = (extra = {}) => ({ workflowsEnabled: true, ...extra });
export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** All runs in the app, one run opened. */
export const openRun = async (page, env, home, n) => { await page.evaluate((h) => { location.hash = h; }, `#/workflows?env=${env}&run=${encodeURIComponent(row(home, n).id)}`); await sleep(2500); const t = page.getByText("All runs", { exact: true }).filter({ visible: true }).first(); if (await t.isVisible().catch(() => false)) { await t.click(); await sleep(1500); } };
export const past = async (page) => { for (const n of ["Start without an agent", "Start"]) { const b = page.getByRole("button", { name: n, exact: true }).filter({ visible: true }).first(); if ((await b.count()) && (await b.isEnabled())) { await b.click(); await sleep(2000); } } };
export const resume = async (page) => { const b = page.getByRole("button", { name: "Resume", exact: true }).filter({ visible: true }).first(); await b.waitFor({ timeout: 12_000 }); await b.click(); };
export const words = async (page) => (await K.text(page)).replace(/\s*\n+\s*/g, " / ").slice(0, 900);
