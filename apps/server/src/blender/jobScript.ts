import { BLENDER_ANIMATION_MAX_FRAMES } from "@t3tools/contracts";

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
MAX_ANIMATION_FRAMES = ${BLENDER_ANIMATION_MAX_FRAMES}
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
FRAME_DRIVER = re.compile(r"\bframe\b")
PHYSICS_MODIFIERS = {"CLOTH", "SOFT_BODY", "FLUID", "DYNAMIC_PAINT", "PARTICLE_SYSTEM"}


def report_progress(stats, *_):
    match = SAMPLES.search(str(stats))
    if match:
        done, total = [int(value) for value in match.groups() if value is not None]
        marker("T3_BLENDER_PROGRESS %d %d" % (done, total))


def has_animation_data(datablock):
    anim = getattr(datablock, "animation_data", None)
    if anim is None:
        return False
    if anim.action is not None:
        return True
    if any(not track.mute and len(track.strips) > 0 for track in anim.nla_tracks):
        return True
    for fcurve in anim.drivers:
        driver = getattr(fcurve, "driver", None)
        if driver is not None and FRAME_DRIVER.search(getattr(driver, "expression", "")):
            return True
    return False


def node_tree_animated(tree, seen):
    if tree is None:
        return False
    key = id(tree)
    if key in seen:
        return False
    seen.add(key)
    if has_animation_data(tree):
        return True
    for node in getattr(tree, "nodes", ()):
        if getattr(node, "bl_idname", "") == "GeometryNodeInputSceneTime":
            return True
        nested = getattr(node, "node_tree", None)
        if nested is not None and node_tree_animated(nested, seen):
            return True
    return False


def scene_fps(scene):
    return round(scene.render.fps / (scene.render.fps_base or 1.0), 3)


def scene_frame_count(scene):
    step = max(1, int(scene.frame_step))
    if scene.frame_end < scene.frame_start:
        return 0
    return ((int(scene.frame_end) - int(scene.frame_start)) // step) + 1


def detect_animation(scene):
    if scene.frame_end <= scene.frame_start:
        return None
    seen_trees = set()
    animated = has_animation_data(scene) or node_tree_animated(getattr(scene, "node_tree", None), seen_trees)
    if not animated and scene.world is not None:
        animated = has_animation_data(scene.world) or node_tree_animated(
            getattr(scene.world, "node_tree", None), seen_trees
        )
    if not animated:
        # An in-range timeline marker that switches cameras animates the shot even without keyframes.
        camera_by_frame = {}
        for m in getattr(scene, "timeline_markers", ()):
            if m.camera is not None and not getattr(m.camera, "hide_render", False) and m.frame not in camera_by_frame:
                camera_by_frame[m.frame] = m.camera
        if camera_by_frame:
            camera_markers = sorted(camera_by_frame.items())
            # Before the first marker, Blender binds the earliest camera marker on the timeline.
            initial_camera = camera_markers[0][1]
            for frame, camera in camera_markers:
                if frame <= scene.frame_start:
                    initial_camera = camera
                elif frame <= scene.frame_end and camera != initial_camera:
                    animated = True
                    break
    if not animated:
        rbw = getattr(scene, "rigidbody_world", None)
        if rbw is not None and rbw.collection is not None and len(rbw.collection.objects) > 0:
            animated = True
    if not animated:
        for obj in scene.objects:
            if has_animation_data(obj):
                animated = True
                break
            data = getattr(obj, "data", None)
            if data is not None:
                if has_animation_data(data) or has_animation_data(getattr(data, "shape_keys", None)):
                    animated = True
                    break
                for mat in getattr(data, "materials", ()) or ():
                    if mat is not None and (
                        has_animation_data(mat)
                        or node_tree_animated(getattr(mat, "node_tree", None), seen_trees)
                    ):
                        animated = True
                        break
                if animated:
                    break
            for mod in getattr(obj, "modifiers", ()) or ():
                if mod.type in PHYSICS_MODIFIERS:
                    animated = True
                    break
                if mod.type == "NODES" and node_tree_animated(getattr(mod, "node_group", None), seen_trees):
                    animated = True
                    break
            if animated:
                break
    if not animated:
        return None
    return {
        "frameStart": int(scene.frame_start),
        "frameEnd": int(scene.frame_end),
        "fps": scene_fps(scene),
        "frameCount": scene_frame_count(scene),
    }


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
                    filepath=path,
                    export_format="GLB",
                    export_apply=True,
                    export_animations=False,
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
    animation_info = detect_animation(scene)
    scene_info = {"objectCount": len(scene.objects), "renderEngine": scene.render.engine}
    if animation_info is not None:
        scene_info["animation"] = animation_info
    result = {"ok": True, "scene": scene_info}
    if mode == "inspect":
        inspection = {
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
        if animation_info is not None:
            inspection["animation"] = animation_info
        result["inspection"] = inspection
    if "preview" in outputs:
        result["previewRevision"] = publish_preview()
    if "render" in outputs:
        if scene.camera is None:
            report({"ok": False, "reason": "no-camera", "message": "The scene has no active camera.", "log": log_tail()})
            sys.exit(0)
        # When a job renders both still and animation, let the animation drive progress.
        track_still_progress = "animation" not in outputs
        if track_still_progress:
            bpy.app.handlers.render_stats.append(report_progress)
        try:
            def render(path):
                scene.render.use_multiview = False
                if hasattr(scene.render.image_settings, "media_type"):
                    scene.render.image_settings.media_type = "IMAGE"
                scene.render.image_settings.file_format = "PNG"
                scene.render.filepath = path
                bpy.ops.render.render(write_still=True)

            publish(render, os.path.join(spec["outputDir"], "render.png"))
        finally:
            if track_still_progress and report_progress in bpy.app.handlers.render_stats:
                bpy.app.handlers.render_stats.remove(report_progress)
    if "animation" in outputs:
        if scene.camera is None:
            report({"ok": False, "reason": "no-camera", "message": "The scene has no active camera.", "log": log_tail()})
            sys.exit(0)
        total_frames = scene_frame_count(scene)
        if total_frames <= 0:
            report({"ok": False, "message": "The scene has no frames to render.", "log": log_tail()})
            sys.exit(0)
        if total_frames > MAX_ANIMATION_FRAMES:
            report({
                "ok": False,
                "reason": "too-many-frames",
                "message": "Animation has %d frames, exceeding the %d-frame limit." % (total_frames, MAX_ANIMATION_FRAMES),
                "log": log_tail(),
            })
            sys.exit(0)
        anim_state = {"frames_done": 0}

        def report_anim_stats(stats, *_):
            match = SAMPLES.search(str(stats))
            if match:
                done, total = [int(value) for value in match.groups() if value is not None]
                if total > 0:
                    marker(
                        "T3_BLENDER_PROGRESS %d %d"
                        % (anim_state["frames_done"] * total + done, total_frames * total)
                    )

        def report_anim_write(*_):
            anim_state["frames_done"] += 1
            marker("T3_BLENDER_PROGRESS %d %d" % (anim_state["frames_done"], total_frames))

        bpy.app.handlers.render_stats.append(report_anim_stats)
        bpy.app.handlers.render_write.append(report_anim_write)
        try:
            def render_animation(path):
                pct = max(1, int(scene.render.resolution_percentage))
                scene.render.resolution_x = max(2, int(scene.render.resolution_x * pct / 100) & ~1)
                scene.render.resolution_y = max(2, int(scene.render.resolution_y * pct / 100) & ~1)
                scene.render.resolution_percentage = 100
                scene.render.use_multiview = False
                if hasattr(scene.render.image_settings, "media_type"):
                    scene.render.image_settings.media_type = "VIDEO"
                scene.render.image_settings.file_format = "FFMPEG"
                scene.render.image_settings.color_mode = "RGB"
                scene.render.ffmpeg.format = "MPEG4"
                scene.render.ffmpeg.codec = "H264"
                scene.render.ffmpeg.constant_rate_factor = "MEDIUM"
                scene.render.ffmpeg.ffmpeg_preset = "GOOD"
                scene.render.ffmpeg.audio_codec = "NONE"
                scene.render.ffmpeg.use_autosplit = False
                scene.render.use_file_extension = False
                scene.render.filepath = path
                bpy.ops.render.render(animation=True)

            publish(render_animation, os.path.join(spec["outputDir"], "animation.mp4"))
        finally:
            if report_anim_stats in bpy.app.handlers.render_stats:
                bpy.app.handlers.render_stats.remove(report_anim_stats)
            if report_anim_write in bpy.app.handlers.render_write:
                bpy.app.handlers.render_write.remove(report_anim_write)
        result["animation"] = {"frames": total_frames, "fps": scene_fps(scene)}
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
