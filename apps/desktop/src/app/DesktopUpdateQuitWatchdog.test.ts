// @effect-diagnostics nodeBuiltinImport:off - Spawns real processes for the watchdog to end.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import { assert, describe, it } from "@effect/vitest";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopUpdateQuitWatchdog from "./DesktopUpdateQuitWatchdog.ts";

const moduleUrl = new URL("./DesktopUpdateQuitWatchdog.ts", import.meta.url).href;

// On request the fixture arms its own watchdog, then blocks its main thread like a hung app.
const FIXTURE = `process.stdin.once("data", async (chunk) => {
  const target = JSON.parse(chunk.toString());
  (await import(${JSON.stringify(moduleUrl)})).spawnWatchdog({ ...target, pid: process.pid });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
});`;

const startApp = (onTestFinished: (cleanup: () => void) => void) => {
  const app = NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", FIXTURE], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  onTestFinished(() => app.kill());
  const output = NodeChildProcess.spawnSync(
    DesktopUpdateQuitWatchdog.powerShellPath(),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `([DateTimeOffset](Get-Process -Id ${app.pid}).StartTime).ToUnixTimeMilliseconds()`,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  return { app, createdAtMs: Number(output.stdout.trim()) };
};

describe.runIf(HostProcess.Platform.defaultValue() === "win32")("DesktopUpdateQuitWatchdog", () => {
  it("ends a hung app that armed it once the grace period passes", async ({ onTestFinished }) => {
    const { app, createdAtMs } = startApp(onTestFinished);
    const exited = NodeEvents.EventEmitter.once(app, "exit");
    app.stdin.write(JSON.stringify({ createdAtMs, graceMs: 200 }));
    await exited;
    assert.isNotNull(app.exitCode);
  });

  it("leaves a process alone when its creation time is off by more than a second", ({
    onTestFinished,
  }) => {
    const { app, createdAtMs } = startApp(onTestFinished);
    const watchdog = NodeChildProcess.spawnSync(
      DesktopUpdateQuitWatchdog.powerShellPath(),
      [
        ...DesktopUpdateQuitWatchdog.powerShellArgs({
          pid: app.pid!,
          createdAtMs: createdAtMs - 5_000,
          graceMs: 100,
        }),
      ],
      { stdio: "ignore", windowsHide: true },
    );
    assert.equal(watchdog.status, 0);
    // spawnSync blocked the event loop, so ask the OS rather than reading app.exitCode.
    assert.doesNotThrow(() => process.kill(app.pid!, 0));
  });
});
