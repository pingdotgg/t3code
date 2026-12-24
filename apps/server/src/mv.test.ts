// @ts-nocheck -- throwaway e2e proof, #64495: E2E_PART = moved | wait | slow | plain
import * as CP from "node:child_process"; import * as FS from "node:fs"; import * as P from "node:path"; import { DatabaseSync } from "node:sqlite";
import { out, sleep, cli, binTs, freePort } from "./e2eSrv.ts"; import * as K from "./e2eKit.ts"; import * as D from "./e2eDesk.ts"; import * as W from "./e2eWs.ts";
import { it } from "vite-plus/test";
const wrap = () => { FS.mkdirSync("C:\\lab", { recursive: true }); const bin = "C:\\Program Files\\Git\\mingw64\\bin\\", exe = "C:\\lab\\git.exe", c = CP.spawnSync("C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe", ["/nologo", `/out:${exe}`, P.join(import.meta.dirname, "e2eGit.cs")], { encoding: "utf8" }); if (c.status) throw new Error("csc " + c.stdout); FS.copyFileSync(bin + "git.exe", bin + "realgit.exe"); for (const f of ["C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Program Files\\Git\\bin\\git.exe", bin + "git.exe"]) { FS.renameSync(f, f + ".orig"); FS.copyFileSync(exe, f); } out("git wrapper: " + CP.spawnSync("git", ["--version"], { encoding: "utf8" }).stdout.trim()); };
it("a moved thread's copy, Windows desktop app", async () => {
D.os(); W.dropGitEnv(); D.build(K.LABEL);
const PART = K.LABEL.split("-")[1], L = K.LABEL, T0 = Date.now(), log = (s) => out(`${L} ${((Date.now() - T0) / 1000).toFixed(1)}s ${s}`);
const root = K.tmp("mv"), B = P.join(root, "workshop"), homeB = P.join(B, "home"), port = await freePort(), O = `http://127.0.0.1:${port}`;
let held = false; globalThis.e2eHold = async (said) => { if (said.includes("CALL ")) for (let i = 0; held && i < 900; i++) await sleep(100); };
const fake = await K.api({ plan: (said, res, tools) => { if (res.length) { lastTool = JSON.stringify(res); return null; } const m = [...said.matchAll(/CALL (\w+) (\{.*?\}) END/g)].at(-1); if (!m) return null; const t = tools.find((t) => t.name.endsWith(`__${m[1]}`)); if (!t) { log(`no tool ${m[1]} among ${tools.length}`); return null; } return [t.name, JSON.parse(m[2])]; } }); let lastTool = null;
const exe = await K.claudeExe(); const env = { ...fake.env(root), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_TOOL_SEARCH: "false" };
const settings = { providerInstances: { claudeAgent: { driver: "claudeAgent", enabled: true, environment: Object.entries(env).map(([name, value]) => ({ name, value, sensitive: false })), config: { enabled: true, binaryPath: exe } } } };
FS.mkdirSync(P.join(homeB, "userdata"), { recursive: true }); FS.writeFileSync(P.join(homeB, "userdata/settings.json"), JSON.stringify(settings));
const origin = K.repo(P.join(root, "origin")), clone = (d) => { FS.mkdirSync(P.dirname(d), { recursive: true }); K.git(root, "clone", "-q", origin, d); K.git(d, "remote", "set-url", "origin", "https://git.example.com/acme/acme.git"); return d; }, src = clone(P.join(root, "source", "acme")), dst = clone(P.join(B, "acme"));
const kid = CP.spawn(process.execPath, [binTs, "--base-dir", homeB, "--host", "127.0.0.1", "--port", String(port), "--no-browser"], { env: D.cleanEnv({ T3CODE_ENVIRONMENT_LABEL: "Workshop" }), cwd: B, stdio: "ignore" });
const slowFlag = "C:\\lab\\slow"; if (PART === "slow") wrap();
const [a] = await Promise.all([D.launch(root, settings, { T3CODE_ENVIRONMENT_LABEL: "Studio" }), K.until(async () => { try { return (await fetch(`${O}/.well-known/t3/environment`)).ok; } catch { return false; } }, 60_000, "Workshop")]), { page } = a; page.setDefaultTimeout(10_000);
const q = (home, sql, ...x) => { const d = new DatabaseSync(P.join(home, "userdata/statev2.sqlite"), { readOnly: true }); try { return d.prepare(sql).all(...x); } finally { d.close(); } };
const recs = (t, id, home = a.home) => q(home, `select payload_json p from orchestration_v2_projection_${t} where thread_id = ?`, id).map((r) => JSON.parse(r.p));
const runs = (id, home = a.home) => recs("runs", id, home).sort((x, y) => x.ordinal - y.ordinal), st = (id, home) => runs(id, home).map((r) => r.status).join(",") || "none", move = (id) => recs("threads", id)[0]?.handoff?.state ?? "-";
const stored = (id) => q(a.home, "select payload_json p from orchestration_v2_projection_context_transfers").map((r) => JSON.parse(r.p)).filter((x) => x.targetThreadId === id && x.type === "merge_back").length;
const done = (id, n, home) => K.until(() => { const r = runs(id, home); return r.length >= n && r.every((x) => ["completed", "rolled_back", "failed", "interrupted"].includes(x.status)); }, 40_000, `turn ${n}`);
try {
  const DEST = (await (await fetch(`${O}/.well-known/t3/environment`)).json()).environmentId;
  K.must(homeB, ["project", "add", dst]); K.must(a.home, ["project", "add", src]); await a.onboarded(); await K.size(a, 1280, 820); for (const n of ["Start without an agent", "Start"]) { const b = page.getByRole("button", { name: n, exact: true }).filter({ visible: true }).first(); if ((await b.count()) && (await b.isEnabled())) { await b.click(); await sleep(2000); } }
  const code = JSON.parse(K.must(homeB, ["auth", "pairing", "create", "--ttl", "1h", "--json"])).credential, lk = await cli(a.home, ["environment", "link", O, "--pairing-code", code, "--access", "full-access"]); if (lk.code) throw new Error(lk.stdout + lk.stderr);
  const ws = await W.connect(a.home, a.state().origin), pid = W.projectId(a.home, src), by = { createdBy: "user", creationSource: "web" };
  const rpc = async (tag, p) => { try { await ws.call(tag, p, undefined, 20_000); return "accepted"; } catch (e) { const s = String(e.message); return `refused: ${s.match(/"cause":"([^"]+)"/)?.[1] ?? s.match(/"message":"([^"]+)"/)?.[1] ?? s.slice(0, 300)}`; } };
  const cmd = (p) => rpc("orchestration.dispatchCommand", { ...by, commandId: W.uid(), ...p });
  const sel = { instanceId: "claudeAgent", model: "claude-haiku-5-5" };
  const send = (id, text) => cmd({ type: "message.dispatch", threadId: id, messageId: W.uid(), text, attachments: [], dispatchMode: { type: "start_immediately" }, modelSelection: sel });
  const make = async (title, texts, wt) => { const id = W.uid(); await W.launch(ws, pid, { threadId: id, title, provider: "claudeAgent", model: sel.model, root: !wt, text: texts[0] }); await done(id, 1); for (let i = 1; i < texts.length; i++) { const r = await send(id, texts[i]); if (r !== "accepted") log(`send ${r}`); await done(id, i + 1); } return id; };
  const go = async (id) => { await a.go(`#/${a.environmentId}/${encodeURIComponent(id)}`); await sleep(1200); };
  const forkUi = async (id) => { await go(id); const b = page.getByRole("button", { name: "Fork from this response" }).last(); await b.hover({ force: true }); await b.click({ force: true }); const f = await K.until(async () => { const h = decodeURIComponent(await page.evaluate(() => location.hash)).split("/")[2]?.split("?")[0]; return h && h !== id ? h : null; }, 15_000, "fork opened"); await send(f, "Another idea"); await done(f, 1); await sleep(800); return f; };
  const toast = async () => (await page.locator("[data-slot^=toast],[role=alert],[role=status]").allInnerTexts()).join(" | ").replace(/\s*\n+\s*/g, " / ").slice(0, 400);
  const mergeUi = async (f) => { await go(f); const b = page.getByRole("button", { name: /^Merge back to/ }).first(); if (!(await b.isVisible().catch(() => false))) { const t = page.getByRole("button", { name: /details/i }).first(); if (await t.isVisible().catch(() => false)) await t.click(); } await b.waitFor(); await b.click(); await sleep(1300); };
  const rewindUi = async (id, name) => { await go(id); const b = page.getByRole("button", { name: "Edit from here" }).last(); await b.scrollIntoViewIfNeeded(); await b.hover({ force: true }); await b.click({ timeout: 6000 }); await page.getByRole("button", { name: "Revert and keep changes" }).click(); await sleep(3000); };
  const cp = (id, n) => { const c = recs("checkpoints", id).find((c) => (c.appRunOrdinal ?? c.runOrdinal ?? c.ordinalWithinScope) === n); if (!c) throw new Error("checkpoint " + JSON.stringify(recs("checkpoints", id)).slice(0, 600)); return { scopeId: c.scopeId, checkpointId: c.id }; };
  const rewindRpc = (id, n, restoreFiles = false) => cmd({ type: "checkpoint.rollback", threadId: id, restoreFiles, ...cp(id, n) });
  const mergeRpc = (f, id) => cmd({ type: "thread.merge_back", sourceThreadId: f, targetThreadId: id, sourcePoint: { type: "run", runId: runs(f).filter((r) => r.status === "completed").at(-1).id } });
  await a.app.evaluate(({ Menu }) => { Menu.prototype.popup = function () { globalThis.e2eMenu = this; }; });
  const moveDialog = async (id, title) => { await go(id); await page.getByText(title, { exact: true }).first().click({ button: "right" }); await sleep(700); const ok = await a.app.evaluate(() => { const all = (m) => m.items.flatMap((x) => [x, ...(x.submenu ? all(x.submenu) : [])]); const x = globalThis.e2eMenu && all(globalThis.e2eMenu).find((x) => x.label.startsWith("Continue on another machine")); x?.click(); return !!x; }); if (!ok) throw new Error("no move item"); const b = page.getByRole("dialog").getByRole("button", { name: /^Move to Workshop/ }); await b.waitFor(); await b.click(); };
  if (PART === "moved") {
    const id = await make("Release checklist", ["First question", "Second change"]), f = await forkUi(id); log(`before the move: turns ${st(id)}, fork ${st(f)}`);
    await moveDialog(id, "Release checklist"); await K.until(() => move(id) === "departed", 20_000, "move"); await sleep(1500);
    await a.go("#/settings/connections"); await page.getByText("List", { exact: true }).filter({ visible: true }).first().click(); await sleep(500); const off = page.getByRole("switch", { name: "Switch off Workshop" }).first(); await off.waitFor(); await off.click(); await page.getByRole("switch", { name: "Switch on Workshop" }).first().waitFor(); await sleep(1200); log("Workshop switched off in this app");
    await K.part(page, "rewind", async () => { await rewindUi(id); log(`RESULT Edit from here on the copy: ${move(id)}, turns ${st(id)}, shown: ${(await page.getByText(/moved to Workshop/).allInnerTexts()).join(" | ").slice(0, 200)}`); await K.shot(page, "moved-rewind"); });
    await K.part(page, "merge", async () => { await mergeUi(f); log(`RESULT Merge back into the copy: stored ${stored(id)}, toast ${await toast()}`); await K.shot(page, "moved-merge"); });
    log(`RESULT same over rpc: rewind ${await rewindRpc(id, 1)} | merge ${await mergeRpc(f, id)} | stored ${stored(id)} turns ${st(id)}`);
    lastTool = null; await send(f, `CALL t3_thread_transfer ${JSON.stringify({ action: "merge_back", threadId: f, targetThreadId: id })} END`); await K.until(() => lastTool, 25_000); log(`RESULT agent merge back into the copy: ${String(lastTool).slice(0, 260)} | stored ${stored(id)}`);
  }
  if (PART === "plain") {
    const id = await make("Ordinary thread", ["First question", "Second change"]), f = await forkUi(id);
    await K.part(page, "merge", async () => { await mergeUi(f); log(`RESULT ordinary Merge back: stored ${stored(id)}, toast ${(await toast()) || "none"}`); });
    const r = await make("Ordinary rewind", ["First question", "Second change"]); await K.part(page, "rewind", async () => { await rewindUi(r); log(`RESULT ordinary Edit from here: turns ${st(r)}`); });
  }
  if (PART === "slow") {
    const id = await make("Fix login redirect", ["First question", "Second change"], true); await go(id); FS.writeFileSync(slowFlag, "7"); const r = rewindRpc(id, 1, true); await sleep(500); log(`rewind with files ${await r}`);
    await moveDialog(id, "Fix login redirect"); await sleep(2500); log(`RESULT move during the rewind: ${move(id)}, screen: ${(await page.locator("[role=dialog]").allInnerTexts()).join(" | ").replace(/\s*\n+\s*/g, " / ").slice(0, 400)}`); await K.shot(page, "slow-move"); FS.rmSync(slowFlag);
    await K.until(() => /rolled_back/.test(st(id)), 15_000); log(`copy ${move(id)} ${st(id)}`); if (move(id) === "-" || move(id) === "failed") { await page.keyboard.press("Escape"); await sleep(600); await moveDialog(id, "Fix login redirect"); await K.until(() => move(id) === "departed", 20_000); log(`RESULT same move after the rewind: ${move(id)}`); }
  }
  if (PART === "wait") {
    const id = await make("Plan the release", ["First question", "Second change"]), f = await forkUi(id); held = true;
    await send(id, `CALL t3_thread_handoff ${JSON.stringify({ environmentId: DEST, continuationPrompt: "Go on there." })} END`); await go(id); const card = page.getByRole("region", { name: /Move this thread/ }).getByRole("button", { name: "Move", exact: true }); await card.waitFor({ timeout: 25_000 }); await sleep(1500); await card.click(); await K.until(() => move(id) === "pending", 10_000, "pending"); await sleep(800);
    log(`waiting: ${move(id)}, turns ${st(id)}, banner ${(await page.getByText(/when this turn ends/).allInnerTexts()).join("|")}`); await K.shot(page, "wait-banner");
    await K.part(page, "merge-wait", async () => { await mergeUi(f); log(`RESULT Merge back while waiting: stored ${stored(id)}, toast ${await toast()}, message on screen ${await page.getByText("Cancel the current machine move before merging back.").first().isVisible().catch(() => false)}`); await K.shot(page, "wait-merge"); });
    log(`RESULT rewind while waiting, second client: ${await rewindRpc(id, 1)} | turns ${st(id)}`);
    await go(id); log(`Edit from here disabled while the turn runs: ${await page.getByRole("button", { name: "Edit from here" }).last().isDisabled().catch((e) => String(e).slice(0, 80))}`);
    await page.getByRole("button", { name: "Keep it here" }).click(); await K.until(() => !["pending", "departing"].includes(move(id)), 8000, "cancelled"); log(`Keep it here clicked: ${move(id)}, turns ${st(id)}`); await K.shot(page, "wait-kept"); held = false; await done(id, 3); await sleep(2500); log(`turn ended: ${move(id)}, turns ${st(id)}, threads on Workshop ${q(homeB, "select count(*) n from orchestration_v2_projection_threads")[0].n}`);
    await K.part(page, "merge-after", async () => { await mergeUi(f); log(`RESULT Merge back after the cancel: stored ${stored(id)}, toast ${(await toast()) || "none"}`); await K.shot(page, "after-merge"); });
    await K.part(page, "rewind-after", async () => { await rewindUi(id); log(`RESULT Edit from here after the cancel: turns ${st(id)}, old text shown ${await page.getByText(/Cancel the current machine move/).count()}`); await K.shot(page, "after-rewind"); });
  }
  ws.close();
} catch (e) { log(`STOPPED ${String(e.stack ?? e).slice(0, 900)}`); await K.shot(page, "stopped").catch(() => {}); } finally { held = false; await a.close(); CP.spawnSync("taskkill", ["/pid", String(kid.pid), "/T", "/F"]); fake.close(); log("done"); }
}, 1_200_000);
