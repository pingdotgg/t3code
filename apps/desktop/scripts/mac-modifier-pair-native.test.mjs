import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Native compilation only runs on the actual macOS host.
const hostPlatform = process.platform;

describe.skipIf(hostPlatform !== "darwin")("macOS modifier-pair helper", () => {
  let directory;
  let stateTestBinary;
  let helperBinary;

  beforeAll(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mac-modifier-pair-test-"));
    stateTestBinary = NodePath.join(directory, "state-test");
    helperBinary = NodePath.join(directory, "t3-mac-modifier-pair");
    const root = NodeURL.fileURLToPath(
      new URL("../../../native/mac-modifier-pair/", import.meta.url),
    );
    NodeChildProcess.execFileSync(
      "xcrun",
      [
        "clang",
        "-std=c11",
        "-O2",
        "-Wall",
        "-Wextra",
        "-Werror",
        NodePath.join(root, "test.c"),
        "-o",
        stateTestBinary,
      ],
      { stdio: "pipe" },
    );
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        NodeURL.fileURLToPath(new URL("./build-mac-modifier-pair.mjs", import.meta.url)),
        "--output",
        helperBinary,
      ],
      { stdio: "pipe" },
    );
  });

  afterAll(() => {
    if (directory) NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  it("matches chord detection and rolled-Shift typing suppression in event-tap and polled modes", () => {
    const result = NodeChildProcess.spawnSync(stateTestBinary, [], { stdio: "pipe" });
    expect(result.status).toBe(0);
  });

  it("emits ready and exits cleanly on SIGTERM", async () => {
    const child = NodeChildProcess.spawn(helperBinary, ["2", "4"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    const ready = new Promise((resolve, reject) => {
      let buffered = "";
      child.stdout.on("data", (chunk) => {
        buffered += chunk.toString();
        if (buffered.includes("ready\n")) resolve();
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`Exited before ready with code ${code}`)));
    });
    await ready;
    child.kill("SIGTERM");
    expect(await exited).toEqual({ code: 0, signal: null });
  });

  it("rejects invalid masks with exit code 64", () => {
    const result = NodeChildProcess.spawnSync(helperBinary, ["0", "4"], { stdio: "pipe" });
    expect(result.status).toBe(64);
  });
});
