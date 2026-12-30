/**
 * Opens Tandem's pill, cards, composer and reader on this desktop and checks what only a real one
 * shows: who has the keyboard, what clicks land on, and what a screen share sees. Then the voice, with
 * a recording for a microphone, no sound, and a stand-in for the cluster.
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
/** A second of a 220 Hz tone and a second of silence, which Chromium plays over and over. */
const recording = () => {
  const rate = 48_000;
  const wav = Buffer.alloc(44 + rate * 4);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(rate * 4, 40);
  for (let at = 0; at < rate; at += 1) {
    wav.writeInt16LE(Math.round(Math.sin((at / rate) * 2 * Math.PI * 220) * 12_000), 44 + at * 2);
  }
  return wav;
};
const packed = (entry) => desktopConfig.pack.find((config) => config.entry.includes(entry));
try {
  await NodeFSP.mkdir(shots, { recursive: true });
  for (const config of [
    {
      ...packed("src/main.ts"),
      entry: ["scripts/tandem-windows-smoke-app.ts", "scripts/tandem-windows-voice-smoke-app.ts"],
      outputOptions: {},
      onSuccess: undefined,
    },
    packed("src/tandem-preload.ts"),
    packed("src/tandem-voice-preload.ts"),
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
  const wav = NodePath.join(out, "microphone.wav");
  await NodeFSP.writeFile(wav, recording());
  const open = (app, args, env = {}) => {
    const run = NodeChildProcess.spawnSync(
      electron,
      [NodePath.join(out, app), `--user-data-dir=${NodePath.join(out, "profile")}`, ...args],
      { stdio: "inherit", timeout: 120_000, env: { ...process.env, ...env } },
    );
    if (run.error) throw run.error;
    process.exitCode ||= run.status ?? 1;
  };
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script.
  for (const scale of process.platform === "win32" ? ["1", "1.5"] : ["1"]) {
    open(
      "tandem-windows-smoke-app.cjs",
      scale === "1" ? [] : [`--force-device-scale-factor=${scale}`],
      { TANDEM_SMOKE_SHOTS: shots, TANDEM_SMOKE_SCALE: scale },
    );
  }
  open(
    "tandem-windows-voice-smoke-app.cjs",
    [
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${wav}`,
      // The recording is read by the process that has the sandbox.
      "--disable-features=AudioServiceSandbox",
      "--mute-audio",
    ],
    { TANDEM_SMOKE_SHOTS: shots },
  );
} finally {
  await NodeFSP.rm(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
