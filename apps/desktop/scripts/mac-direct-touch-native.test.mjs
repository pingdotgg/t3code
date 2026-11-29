import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

// oxlint-disable-next-line t3code/no-global-process-runtime -- AppKit compilation only runs on the actual macOS host.
const hostPlatform = process.platform;
const root = NodeURL.fileURLToPath(new URL("../../../native/mac-direct-touch/", import.meta.url));
const macOSMajor =
  hostPlatform === "darwin"
    ? Number.parseInt(
        NodeChildProcess.execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }),
        10,
      )
    : 0;

describe.skipIf(hostPlatform !== "darwin")("macOS direct touch library", () => {
  let directory;
  beforeAll(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-direct-touch-test-"));
  });
  afterAll(() => {
    if (directory) NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  it.skipIf(macOSMajor < 27)(
    "attaches its recognizer to a real view only while regions exist",
    () => {
      const executable = NodePath.join(directory, "direct-touch-test");
      NodeChildProcess.execFileSync(
        "xcrun",
        [
          "clang",
          "-fobjc-arc",
          "-Wall",
          "-Wextra",
          "-Werror",
          "-framework",
          "AppKit",
          NodePath.join(root, "DirectTouch.m"),
          NodePath.join(root, "test.m"),
          "-o",
          executable,
        ],
        { stdio: "pipe" },
      );
      expect(NodeChildProcess.execFileSync(executable, { encoding: "utf8" })).toBe("ok\n");
    },
  );

  it.each([
    ["arm64", "arm64"],
    ["universal", "x86_64 arm64"],
  ])("builds the %s library that packaging stages", (arch, slices) => {
    // One staged path for both builds, so a stale library from the other architecture is replaced.
    const output = NodePath.join(directory, "mac-direct-touch", "t3-direct-touch.dylib");
    NodeChildProcess.execFileSync(process.execPath, [
      NodeURL.fileURLToPath(new URL("./build-mac-direct-touch.mjs", import.meta.url)),
      "--arch",
      arch,
      "--output",
      output,
    ]);
    const archs = NodeChildProcess.execFileSync("lipo", ["-archs", output], { encoding: "utf8" });
    expect(archs.trim().split(" ").toSorted()).toEqual(slices.split(" ").toSorted());
    const symbols = NodeChildProcess.execFileSync("nm", ["-gU", "-arch", "arm64", output], {
      encoding: "utf8",
    });
    for (const symbol of ["t3DirectTouchInstall", "t3DirectTouchSetRegion", "t3DirectTouchRemove"])
      expect(symbols).toContain(`_${symbol}`);
  });
});
