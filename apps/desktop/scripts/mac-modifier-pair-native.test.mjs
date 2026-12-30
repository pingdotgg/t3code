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
  let executable;

  beforeAll(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mac-modifier-pair-test-"));
    executable = NodePath.join(directory, "state-test");
    const root = NodeURL.fileURLToPath(
      new URL("../../../native/mac-modifier-pair/", import.meta.url),
    );
    NodeChildProcess.execFileSync(
      "xcrun",
      [
        "clang",
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        NodePath.join(root, "test.c"),
        "-o",
        executable,
      ],
      { stdio: "pipe" },
    );
  });

  afterAll(() => {
    if (directory) NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  it("suppresses rolled-Shift typing in event-tap and polled modes", () => {
    const result = NodeChildProcess.spawnSync(executable, [], { stdio: "pipe" });
    expect(result.status).toBe(0);
  });
});
