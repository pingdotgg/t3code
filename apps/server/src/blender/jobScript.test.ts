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
    // Blender's default 1..250 frame range with no keyframes is not an animated scene.
    assert.strictEqual(result.scene.animation, undefined);
  });

  it("detects keyframed animation, renders an MP4 even at odd dimensions, and rejects >1000 frames", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-blender-anim-"));
    dirs.push(root);
    const work = NodePath.join(root, "work");
    const out = NodePath.join(root, "out");
    NodeFS.mkdirSync(work);
    NodeFS.mkdirSync(out);
    NodeFS.writeFileSync(NodePath.join(root, "job.py"), BLENDER_JOB_SCRIPT);

    const animCode = [
      "import bpy",
      "s = bpy.context.scene",
      "s.render.engine = 'BLENDER_WORKBENCH'",
      "s.render.resolution_x = 101",
      "s.render.resolution_y = 65",
      "s.render.resolution_percentage = 100",
      "s.render.use_multiview = True",
      "s.render.image_settings.views_format = 'INDIVIDUAL'",
      "s.render.ffmpeg.use_autosplit = True",
      "s.frame_start = 1",
      "s.frame_end = 3",
      "s.render.fps = 24",
      "cam2_data = bpy.data.cameras.new('Cam2')",
      "cam2 = bpy.data.objects.new('Cam2', cam2_data)",
      "s.collection.objects.link(cam2)",
      "m1 = s.timeline_markers.new('Cut1', frame=1)",
      "m1.camera = s.camera",
      "m2 = s.timeline_markers.new('Cut2', frame=2)",
      "m2.camera = cam2",
    ].join("\n");
    const blendPath = NodePath.join(root, "animated.blend");
    const codePath = NodePath.join(work, "make.py");
    NodeFS.writeFileSync(codePath, animCode);
    const resultPath = NodePath.join(work, "result.json");
    NodeFS.writeFileSync(
      NodePath.join(work, "spec.json"),
      JSON.stringify({
        resultPath,
        outputDir: out,
        outputs: ["animation"],
        mode: "script",
        codePath,
        codeName: "<code>",
        savePath: blendPath,
      }),
    );
    const run = NodeChildProcess.spawnSync(
      BLENDER,
      [
        "--background",
        "--factory-startup",
        "--disable-autoexec",
        "--python-exit-code",
        "23",
        "--python",
        NodePath.join(root, "job.py"),
        "--",
        NodePath.join(work, "spec.json"),
      ],
      { encoding: "utf8" },
    );
    const result = JSON.parse(NodeFS.readFileSync(resultPath, "utf8"));
    assert.strictEqual(run.status, 0, result.message);
    assert.deepStrictEqual(result.scene.animation, {
      frameStart: 1,
      frameEnd: 3,
      fps: 24,
      frameCount: 3,
    });
    assert.deepStrictEqual(result.animation, { frames: 3, fps: 24 });
    assert.match(run.stdout, /T3_BLENDER_PROGRESS 3 3/);
    const mp4 = NodeFS.readFileSync(NodePath.join(out, "animation.mp4"));
    assert.strictEqual(mp4.subarray(4, 8).toString("ascii"), "ftyp");

    // Over-cap frame range fails cleanly with too-many-frames.
    const capCode =
      "import bpy\nbpy.context.scene.frame_start = 1\nbpy.context.scene.frame_end = 1001\n";
    NodeFS.writeFileSync(codePath, capCode);
    const capResultPath = NodePath.join(work, "cap-result.json");
    NodeFS.writeFileSync(
      NodePath.join(work, "cap-spec.json"),
      JSON.stringify({
        resultPath: capResultPath,
        outputDir: out,
        outputs: ["animation"],
        mode: "script",
        codePath,
        codeName: "<code>",
      }),
    );
    const capRun = NodeChildProcess.spawnSync(BLENDER, [
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      "--python-exit-code",
      "23",
      "--python",
      NodePath.join(root, "job.py"),
      "--",
      NodePath.join(work, "cap-spec.json"),
    ]);
    const capResult = JSON.parse(NodeFS.readFileSync(capResultPath, "utf8"));
    assert.strictEqual(capRun.status, 0);
    assert.strictEqual(capResult.ok, false);
    assert.strictEqual(capResult.reason, "too-many-frames");
  });
});
