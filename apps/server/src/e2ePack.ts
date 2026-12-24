// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process"; import * as FS from "node:fs"; import * as P from "node:path"; import { out } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts";
const T = "C:\\e2etmp";
/** The real NSIS installer of this revision. The script stops at the unsigned file limit, so the result is taken from its kept stage. */
export function build(version, port) {
  const tmp = P.join(T, version); FS.mkdirSync(tmp, { recursive: true }); let err = ""; const t = Date.now();
  try { D.sh(process.execPath, ["scripts/build-desktop-artifact.ts", "--platform", "win", "--target", "nsis", "--arch", "x64", "--skip-build", "--keep-stage", "--build-version", version, "--output-dir", P.join(tmp, "o"), ...(port ? ["--mock-updates", "--mock-update-server-port", String(port)] : [])], { env: D.cleanEnv({ TEMP: tmp, TMP: tmp, CSC_IDENTITY_AUTO_DISCOVERY: "false", GITHUB_REPOSITORY: "" }), timeout: 900_000 }); } catch (e) { err = String(e.message).replace(/\s+/g, " ").slice(-260); }
  const hit = []; const go = (d, n) => { let es = []; try { es = FS.readdirSync(d, { withFileTypes: true }); } catch {} for (const e of es) { const p = P.join(d, e.name); if (e.name === "win-unpacked") hit.push(d); else if (e.isDirectory() && n && e.name !== "node_modules") go(p, n - 1); } }; go(tmp, 7);
  const dist = hit[0]; if (!dist) throw new Error("no package: " + err); const setup = FS.readdirSync(dist).find((f) => f.endsWith(".exe")); if (!setup) throw new Error("no installer in " + FS.readdirSync(dist) + err);
  out(`installer ${setup} built in ${Math.round((Date.now() - t) / 1000)} s; files ${FS.readdirSync(dist).join(", ")}${err ? `; script ended with: ${err}` : ""}`); return { dist, setup: P.join(dist, setup) };
}
export function install(setup) {
  const i = CP.spawnSync(setup, ["/S", "/D=C:\\t3inst"], { timeout: 300_000, env: D.cleanEnv() }); const exe = FS.readdirSync("C:\\t3inst").find((f) => /^T3 Code.*\.exe$/i.test(f)); out(`silent install exit ${i.status}: ${exe}`); if (!exe) throw new Error("not installed"); return P.join("C:\\t3inst", exe);
}
export const nsis = (v, port) => { const b = build(v, port); return { ...b, exe: install(b.setup) }; };
