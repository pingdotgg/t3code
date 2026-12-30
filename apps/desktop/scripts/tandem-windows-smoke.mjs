/**
 * Opens Tandem's pill, cards, composer and reader on this desktop and checks what only a real one
 * shows: who has the keyboard, what clicks land on, and what a screen share sees.
 *
 *     node scripts/tandem-windows-smoke.mjs <folder for screenshots>
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { build } from "vite-plus/pack";

import desktopConfig from "../vite.config.ts";
import { ensureElectronRuntime } from "./ensure-electron-runtime.mjs";

const desktop = NodePath.join(import.meta.dirname, "..");
const shots = NodePath.resolve(process.argv[2] ?? "tandem-smoke");
const out = await NodeFSP.mkdtemp(NodePath.join(desktop, ".tandem-smoke-"));
const packed = (entry) => desktopConfig.pack.find((config) => config.entry.includes(entry));
try {
  await NodeFSP.mkdir(shots, { recursive: true });
  for (const config of [
    {
      ...packed("src/main.ts"),
      entry: ["scripts/tandem-windows-smoke-app.ts"],
      onSuccess: undefined,
    },
    packed("src/tandem-preload.ts"),
  ]) {
    await build({
      ...config,
      config: false,
      cwd: desktop,
      outDir: out,
      clean: false,
      sourcemap: false,
      logLevel: "error",
    });
  }
  const electron = ensureElectronRuntime();
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script.
  for (const scale of process.platform === "win32" ? ["1", "1.5"] : ["1"]) {
    const run = NodeChildProcess.spawnSync(
      electron,
      [
        NodePath.join(out, "tandem-windows-smoke-app.cjs"),
        `--user-data-dir=${NodePath.join(out, "profile")}`,
        ...(scale === "1" ? [] : [`--force-device-scale-factor=${scale}`]),
      ],
      {
        stdio: "inherit",
        timeout: 120_000,
        env: { ...process.env, TANDEM_SMOKE_SHOTS: shots, TANDEM_SMOKE_SCALE: scale },
      },
    );
    if (run.error) throw run.error;
    process.exitCode ||= run.status ?? 1;
  }
} finally {
  await NodeFSP.rm(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
