// @effect-diagnostics nodeBuiltinImport:off -- Runs the real job script in an installed Blender.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, describe, it } from "vite-plus/test";

import { BLENDER_JOB_SCRIPT } from "./jobScript.ts";

const BLENDER = process.env.T3_TEST_BLENDER ?? "blender";
const blenderInstalled = NodeChildProcess.spawnSync(BLENDER, ["--version"]).status === 0;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

// Needs a real Blender on PATH (or T3_TEST_BLENDER); machines without one skip it.
describe.skipIf(!blenderInstalled)("BLENDER_JOB_SCRIPT in Blender", () => {
  it("gives a workspace script its own __file__, so it can read files beside it", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-blender-script-"));
    dirs.push(root);
    const tools = NodePath.join(root, "workspace", "tools");
    const work = NodePath.join(root, "work");
    NodeFS.mkdirSync(tools, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(root, "out"));
    NodeFS.mkdirSync(work);
    const scriptFile = NodePath.join(tools, "build.py");
    const code =
      'from pathlib import Path\nprint((Path(__file__).parent / "size.txt").read_text())\n';
    NodeFS.writeFileSync(NodePath.join(tools, "size.txt"), "42 mm");
    NodeFS.writeFileSync(scriptFile, code);
    NodeFS.writeFileSync(NodePath.join(work, "code.py"), code);
    NodeFS.writeFileSync(NodePath.join(root, "job.py"), BLENDER_JOB_SCRIPT);
    const resultPath = NodePath.join(work, "result.json");
    NodeFS.writeFileSync(
      NodePath.join(work, "spec.json"),
      JSON.stringify({
        resultPath,
        outputDir: NodePath.join(root, "out"),
        outputs: [],
        mode: "script",
        codePath: NodePath.join(work, "code.py"),
        codeName: scriptFile,
        blankPath: NodePath.join(work, "blank.blend"),
      }),
    );
    const run = NodeChildProcess.spawnSync(BLENDER, [
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      "--python-exit-code",
      "23",
      "--python",
      NodePath.join(root, "job.py"),
      "--",
      NodePath.join(work, "spec.json"),
    ]);
    const result = JSON.parse(NodeFS.readFileSync(resultPath, "utf8"));
    assert.strictEqual(run.status, 0, result.message);
    assert.strictEqual(result.log, "42 mm\n");
  });
});
