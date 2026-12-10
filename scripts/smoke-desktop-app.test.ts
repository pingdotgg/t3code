// @effect-diagnostics nodeBuiltinImport:off - Runs the real smoke script against a missing executable.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { expect, it } from "vite-plus/test";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

// regression: #52510
it("reports a launch failure and removes its fixture when the executable cannot spawn", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-smoke-desktop-"));
  const tmp = NodePath.join(root, "tmp");
  await NodeFSP.mkdir(tmp);
  try {
    const result = await execFile(
      process.execPath,
      [
        NodePath.join(import.meta.dirname, "smoke-desktop-app.ts"),
        "--executable",
        NodePath.join(root, "missing-app"),
        "--artifacts-dir",
        NodePath.join(root, "artifacts"),
      ],
      { env: { ...process.env, TMPDIR: tmp } },
    ).then(
      () => ({ code: 0, stderr: "" }),
      (error: { code: number; stderr: string }) => error,
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Desktop launch check failed while launching the app.");
    expect(await NodeFSP.readdir(tmp)).toEqual([]);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
