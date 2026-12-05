/**
 * Run inside Blender with `-- <spec>`: writes results to `resultPath` and emits
 * `T3_BLENDER_PROGRESS` / `T3_BLENDER_PREVIEW` markers. `script` mode runs agent code before saving.
 */
export const BLENDER_JOB_SCRIPT = String.raw`
import contextlib
import io
import json
import os
import re
import sys
import traceback

spec_path = sys.argv[sys.argv.index("--") + 1]
with open(spec_path, encoding="utf-8") as spec_file:
    spec = json.load(spec_file)

MAX_LOG = 4000
MAX_OBJECTS = 200
log = io.StringIO()


def log_tail():
    return log.getvalue()[-MAX_LOG:]


def report(result):
    staging = spec["resultPath"] + ".partial"
    with open(staging, "w", encoding="utf-8") as result_file:
        json.dump(result, result_file)
    os.replace(staging, spec["resultPath"])


def publish(write, final):
    root, extension = os.path.splitext(final)
    staging = root + ".partial" + extension
    write(staging)
    os.replace(staging, final)


def marker(line):
    # Agent code's prints are captured, so markers go to the real stdout.
    sys.__stdout__.write(line + "\n")
    sys.__stdout__.flush()


SAMPLES = re.compile(r"(?:Sample (\d+)/(\d+)|Rendering (\d+) / (\d+) samples)")


def report_progress(stats, *_):
    match = SAMPLES.search(str(stats))
    if match:
        done, total = [int(value) for value in match.groups() if value is not None]
        marker("T3_BLENDER_PROGRESS %d %d" % (done, total))


try:
    import bpy

    mode = spec.get("mode", "scene")
    outputs = spec.get("outputs", [])
    preview_revision = 0

    def publish_preview():
        """Exports the current scene as the open viewer's next preview."""
        global preview_revision
        if "preview" not in outputs:
            return None
        preview_revision += 1
        # The exporter's own logging stays out of what agent code printed.
        with contextlib.redirect_stdout(sys.__stdout__):
            publish(
                lambda path: bpy.ops.export_scene.gltf(
                    filepath=path, export_format="GLB", export_apply=True
                ),
                os.path.join(spec["outputDir"], "preview-%d.glb" % preview_revision),
            )
        marker("T3_BLENDER_PREVIEW %d" % preview_revision)
        return preview_revision

    if mode == "script":
        if spec.get("blankPath"):
            bpy.ops.wm.read_homefile(use_empty=True)
            # A private path, so a save in agent code succeeds without touching the workspace.
            bpy.ops.wm.save_as_mainfile(filepath=spec["blankPath"])
        # Saves inside agent code land on the private copy; never leave .blend1 backups.
        bpy.context.preferences.filepaths.save_version = 0
        with open(spec["codePath"], encoding="utf-8") as code_file:
            code = code_file.read()
        code_name = spec.get("codeName", "<code>")
        namespace = {"__name__": "__main__", "bpy": bpy, "publish_preview": publish_preview}
        # A workspace script finds its sibling files through __file__.
        if os.path.isabs(code_name):
            namespace["__file__"] = code_name
        with contextlib.redirect_stdout(log):
            exec(compile(code, code_name, "exec"), namespace)
        if spec.get("savePath"):
            bpy.ops.wm.save_as_mainfile(
                filepath=spec["savePath"], check_existing=False, copy=True, relative_remap=True
            )

    scene = bpy.context.scene
    result = {
        "ok": True,
        "scene": {"objectCount": len(scene.objects), "renderEngine": scene.render.engine},
    }
    if mode == "inspect":
        result["inspection"] = {
            "objectCount": len(scene.objects),
            "renderEngine": scene.render.engine,
            "activeCamera": scene.camera.name if scene.camera else None,
            "objects": [
                {
                    "name": obj.name,
                    "type": obj.type,
                    "dimensions": [round(value, 4) for value in obj.dimensions],
                    "selected": obj.select_get(),
                }
                for obj in list(scene.objects)[:MAX_OBJECTS]
            ],
        }
    if "preview" in outputs:
        result["previewRevision"] = publish_preview()
    if "render" in outputs:
        if scene.camera is None:
            report({"ok": False, "reason": "no-camera", "message": "The scene has no active camera.", "log": log_tail()})
            sys.exit(0)
        bpy.app.handlers.render_stats.append(report_progress)

        def render(path):
            scene.render.image_settings.file_format = "PNG"
            scene.render.filepath = path
            bpy.ops.render.render(write_still=True)

        publish(render, os.path.join(spec["outputDir"], "render.png"))
    if mode == "script":
        result["log"] = log_tail()
    report(result)
except SystemExit:
    raise
except BaseException as error:
    if spec.get("mode") == "script":
        # Start at the agent's own code, so the job script's frame does not spend the budget.
        tb = error.__traceback__
        while tb is not None and tb.tb_frame.f_code.co_filename != spec.get("codeName"):
            tb = tb.tb_next
        message = "".join(
            traceback.format_exception(type(error), error, tb or error.__traceback__)
        )
    else:
        message = "".join(traceback.format_exception_only(type(error), error))
    report({"ok": False, "message": message.strip()[-1000:], "log": log_tail()})
    raise
`;
