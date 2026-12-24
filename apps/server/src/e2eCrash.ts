// @ts-nocheck -- throwaway e2e proof
import * as FS from "node:fs"; import * as P from "node:path";
import { out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts";
export const L = D.LABEL;
export const shot = async (page, n) => (process.env.OUTDIR ? FS.writeFileSync(P.join(process.env.OUTDIR, `${L}-${n}.png`), await page.screenshot()) : D.shot(page, n));
/** Counts real renderer crashes of the main window, as the app itself sees them. */
export const watch = (a) => a.app.evaluate(({ app, BrowserWindow }) => { globalThis.GONE = []; const on = (w) => w.webContents.on("render-process-gone", (_e, d) => globalThis.GONE.push(`${d.reason} ${d.exitCode}`)); BrowserWindow.getAllWindows().forEach(on); app.on("browser-window-created", (_e, w) => on(w)); return process.versions.electron; });
export const gone = (a) => a.app.evaluate(() => globalThis.GONE);
/** Every size container that sits inside a content-visibility:auto box. */
export const inventory = async (page, what) => out(`${L} CONTAINERS ${what}: ${JSON.stringify(await page.evaluate(() => { const seen = {}; let rows = 0; for (const r of document.querySelectorAll("*")) { if (getComputedStyle(r).contentVisibility !== "auto") continue; rows++; for (const e of [r, ...r.querySelectorAll("*")]) { const s = getComputedStyle(e); if (s.containerType === "normal" || !/size/.test(s.containerType)) continue; const k = `${e.tagName.toLowerCase()} ${s.containerType} marker=${s.scrollMarkerGroup} ${String(e.className).slice(0, 60)}`; seen[k] = (seen[k] ?? 0) + 1; } } return { rows, seen }; }))}`);
/** Random user steps with a fixed seed until the time is up or the window crashes. */
export async function use(a, ms, seed, steps) {
  let s = (seed * 2654435761) >>> 0; const R = (n) => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % n; };
  const names = Object.keys(steps), log = [], t = Date.now(), before = (await gone(a)).length;
  while (Date.now() - t < ms) {
    const n = names[R(names.length)]; log.push(n);
    await Promise.race([steps[n](R).catch(() => {}), sleep(4000)]);
    const g = await gone(a); if (g.length > before) return { crashed: g.at(-1), afterMs: Date.now() - t, steps: log.length, last: log.slice(-6) };
  }
  return { crashed: null, afterMs: Date.now() - t, steps: log.length };
}
/** Two apps on one Linux machine share a lock through HOME. */
export const own = (root) => { if (process.platform !== "linux") return {}; const HOME = P.join(root, "user"); FS.mkdirSync(HOME, { recursive: true }); return { HOME }; };
export const home = async (a) => { const b = a.page.getByRole("button", { name: "Start", exact: true }); if ((await b.isVisible().catch(() => false)) && (await b.isEnabled().catch(() => false))) { await b.click(); await sleep(1500); } await a.go("#/"); await sleep(1500); };
/**
 * What React and the app do to rows, many times a second on the app's own rows: a moved row is taken out and put back
 * (React's insertBefore), the interface font size changes, the list scrolls, a row gets the focus, a style is read.
 */
const page = ([sel, seed, ms]) => (async () => {
  let s = (seed * 2654435761) >>> 0; const R = (n) => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % n; };
  const rows = () => [...document.querySelectorAll(sel)], frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
  let scroller = rows()[0]; while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
  const el = () => { const r = rows(), x = r[R(r.length)], a = [x, ...x.querySelectorAll("*")]; return a[R(a.length)]; }, row = () => { const r = rows(); return r[R(r.length)]; };
  const ops = {
    move: () => { for (let k = 1 + R(4); k--; ) { const x = row(), p = x.parentElement, n = x.nextSibling; x.remove(); p.insertBefore(x, n); } },
    font: () => { document.documentElement.style.fontSize = `${15 + R(3)}px`; }, scroll: () => { scroller?.scrollTo(0, R(scroller.scrollHeight)); },
    focus: () => { const x = row(); (x.querySelector("button,[role=button],a") ?? x).focus({ preventScroll: true }); }, style: () => getComputedStyle(el()).width, visible: () => el().checkVisibility(), into: () => row().scrollIntoView({ block: "nearest" }),
  };
  const names = Object.keys(ops), end = performance.now() + ms; let n = 0;
  while (performance.now() < end) { for (let k = 1 + R(5); k--; n++) ops[names[R(names.length)]](); if (R(3)) await frame(); }
  document.documentElement.style.fontSize = ""; return n;
})();
export async function storm(a, sel, total, open) {
  const end = Date.now() + total; let seed = 1, steps = 0; const crashes = [];
  while (Date.now() < end) {
    const before = (await gone(a)).length, t = Date.now(); let alive = true;
    const dead = (async () => { while (alive) { if ((await gone(a)).length > before) return "CRASH"; await sleep(100); } })();
    const r = await Promise.race([dead, a.page.evaluate(page, [sel, seed++, Math.min(4000, end - Date.now())]).catch(() => sleep(1500).then(() => "CRASH?")), sleep(12_000).then(() => "STUCK")]); alive = false;
    if (typeof r === "number") { steps += r; continue; }
    crashes.push(`${r} ${Date.now() - t} ms`); await sleep(2500);
    for (let i = 0; i < 20 && !(await Promise.race([a.page.evaluate(() => document.readyState === "complete").catch(() => false), sleep(1000)])); i++) await sleep(500);
    try { await open(); } catch (e) { out(`${L} could not go on after the crash: ${String(e).slice(0, 200)}`); break; }
  }
  out(`${L} STORM ${sel}: steps ${steps}, crashes ${crashes.length} ${JSON.stringify(crashes)}, electron says ${JSON.stringify(await gone(a))}`);
}
const CONTAINERS = '[class*="container-type:size"],[class*="@container/pr-row-meta"],[data-thread-item] span[class~="@container"]';
/** Main build: the same screen three times, the last one with the new rule added to the same boxes. Fixed build: three plain pictures. Never switches the rule off. */
export const same = async (a, what) => { const pics = []; await a.page.mouse.move(2, 2); await sleep(800); const add = L.includes("base");
  for (const n of [1, 2, 3, 4]) { if (n === 3) await a.page.addStyleTag({ content: `x-nothing{color:red}` }); if (add && n === 4) await a.page.addStyleTag({ content: `:is(${CONTAINERS}){scroll-marker-group:after}:is(${CONTAINERS})::scroll-marker-group{display:none}` }); await sleep(400); const on = await a.page.evaluate((c) => [...document.querySelectorAll(c)].filter((e) => getComputedStyle(e).scrollMarkerGroup === "after").length, CONTAINERS); pics.push([on, await a.page.screenshot({ animations: "disabled", caret: "hide" }), await a.page.evaluate((c) => JSON.stringify([...document.querySelectorAll(c)].slice(0, 7).flatMap((e) => [...(e.closest('button,[role=button]') ?? e).querySelectorAll('*')].map((x) => { const r = x.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }))), CONTAINERS)]); }
  if (process.env.OUTDIR) pics.forEach((x, i) => FS.writeFileSync(P.join(process.env.OUTDIR, `${L}-${what}-p${i + 1}.png`), x[1])); else if (!pics[2][1].equals(pics[3][1])) { await D.png(`${L}-${what}-p3`, pics[2][1]); await D.png(`${L}-${what}-p4`, pics[3][1]); }
  out(`${L} PIXELS ${what}: boxes with the rule ${pics.map((p) => p[0])}, 1=2 ${pics[0][1].equals(pics[1][1])}, unrelated rule 2=3 ${pics[1][1].equals(pics[2][1])}, ${add ? 'our rule' : 'nothing'} 3=4 ${pics[2][1].equals(pics[3][1])}, ${pics[0][1].length} bytes, boxes 3=4 ${pics[2][2] === pics[3][2]} (${JSON.parse(pics[3][2]).length}), crashes ${(await gone(a)).length}`); };
/** Last step, fixed build only: switch the rule off for the same storm. The crash has to come back. */
export const off = async (a, sel) => { if (L.includes("base")) return; out(`${L} OFF before: crashes ${(await gone(a)).length}`); await a.page.addStyleTag({ content: "*{scroll-marker-group:none!important}" }).catch(() => {}); await sleep(600); out(`${L} OFF rule switched off: crashes ${(await gone(a)).length}`); if (!(await gone(a)).length) await storm(a, sel, 6000, async () => { throw new Error("done"); }); };
