// @effect-diagnostics nodeBuiltinImport:off -- The test writes a stub helper script to disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { makeWindowsFolderOpener } from "./WindowsShellOpen.ts";

const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-shell-open-"));
afterAll(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

// Stands in for the ShellExecuteW helper: "stall" blocks it like a hung shell handler,
// "crash" kills it, anything else opens.
const helperPath = NodePath.join(directory, "helper.cjs");
NodeFS.writeFileSync(
  helperPath,
  `process.on("message", ({ requestId, path }) => {
  if (path === "stall") for (;;) {}
  if (path === "crash") process.exit(1);
  process.send({ requestId, opened: true });
});`,
);

describe("makeWindowsFolderOpener", () => {
  it("times out a stalled open and starts a new helper for the next one", async () => {
    const open = makeWindowsFolderOpener(helperPath, 500);
    expect(await open("C:\\project")).toBe("opened");
    expect(await open("stall")).toBe("timed-out");
    expect(await open("C:\\project")).toBe("opened");
  });

  it("reports a failed helper so the caller can fall back", async () => {
    const open = makeWindowsFolderOpener(helperPath, 5_000);
    expect(await open("crash")).toBe("failed");
    expect(await open("C:\\project")).toBe("opened");
  });
});
