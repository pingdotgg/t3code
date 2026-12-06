// @effect-diagnostics nodeBuiltinImport:off - Runs the swap script in a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { SWAP_BUNDLE_SCRIPT, isAdHocOrUnsigned } from "./macBundleUpdate.ts";

const directories: Array<string> = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const exitedPid = () => NodeChildProcess.spawnSync("sh", ["-c", "exit 0"]).pid;

function setup(options: { readonly stageNewBundle: boolean }) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bundle-swap-"));
  directories.push(root);
  const app = NodePath.join(root, "T3CodeJP.app");
  NodeFS.mkdirSync(app);
  NodeFS.writeFileSync(NodePath.join(app, "version"), "old");
  const stage = NodePath.join(root, ".T3CodeJP.app-update-x");
  const staged = NodePath.join(stage, "T3CodeJP.app");
  NodeFS.mkdirSync(stage);
  if (options.stageNewBundle) {
    NodeFS.mkdirSync(staged);
    NodeFS.writeFileSync(NodePath.join(staged, "version"), "new");
  }
  const result = NodeChildProcess.spawnSync("sh", [
    "-c",
    SWAP_BUNDLE_SCRIPT,
    "t3-update",
    String(exitedPid()),
    stage,
    staged,
    app,
    "0",
  ]);
  return { app, stage, status: result.status };
}

describe("SWAP_BUNDLE_SCRIPT", () => {
  it("replaces the bundle and removes the staging directory", () => {
    const { app, stage, status } = setup({ stageNewBundle: true });
    expect(status).toBe(0);
    expect(NodeFS.readFileSync(NodePath.join(app, "version"), "utf8")).toBe("new");
    expect(NodeFS.existsSync(stage)).toBe(false);
  });

  it("restores the installed bundle when the new one cannot move into place", () => {
    const { app, status } = setup({ stageNewBundle: false });
    expect(status).toBe(0);
    expect(NodeFS.readFileSync(NodePath.join(app, "version"), "utf8")).toBe("old");
  });
});

describe("isAdHocOrUnsigned", () => {
  it.each([
    { stderr: "Executable=/A.app/Contents/MacOS/A\nSignature=adhoc\n", status: 0, expected: true },
    { stderr: "/A.app: code object is not signed at all\n", status: 1, expected: true },
    {
      stderr: "Authority=Developer ID Application: Example (TEAM123)\nTeamIdentifier=TEAM123\n",
      status: 0,
      expected: false,
    },
  ])("reads codesign output %#", ({ stderr, status, expected }) => {
    expect(isAdHocOrUnsigned({ status, stderr })).toBe(expected);
  });
});
