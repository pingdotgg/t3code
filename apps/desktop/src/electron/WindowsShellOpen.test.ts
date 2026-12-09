// @effect-diagnostics nodeBuiltinImport:off -- The test writes stub worker scripts to disk.
// @effect-diagnostics globalTimers:off -- The test samples the main thread's timers during a stall.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { makeWindowsFolderOpener } from "./WindowsShellOpen.ts";

const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-shell-open-"));
afterAll(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

// Stands in for the ShellExecuteW worker: "stall" blocks the thread like a hung shell handler,
// "crash" kills the worker, anything else opens.
const workerPath = NodePath.join(directory, "worker.cjs");
NodeFS.writeFileSync(
  workerPath,
  `const { parentPort } = require("node:worker_threads");
parentPort.on("message", ({ requestId, path }) => {
  if (path === "stall") for (;;) {}
  if (path === "crash") throw new Error("native module failed to load");
  parentPort.postMessage({ requestId, opened: true });
});`,
);

describe("makeWindowsFolderOpener", () => {
  it("keeps the main thread running through a stalled open and recovers with a new worker", async () => {
    const open = makeWindowsFolderOpener(workerPath, 200);
    expect(await open("C:\\project")).toBe("opened");

    let ticks = 0;
    const interval = setInterval(() => ticks++, 10);
    const stalled = await open("stall");
    clearInterval(interval);
    expect(stalled).toBe("timed-out");
    expect(ticks).toBeGreaterThan(5);

    expect(await open("C:\\project")).toBe("opened");
  });

  it("reports a failed worker so the caller can fall back", async () => {
    const open = makeWindowsFolderOpener(workerPath, 2_000);
    expect(await open("crash")).toBe("failed");
    expect(await open("C:\\project")).toBe("opened");
  });
});
