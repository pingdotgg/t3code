import * as Schema from "effect/Schema";

import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "./chatAttachment.ts";

/** Oldest Blender release the integration accepts: the oldest LTS line still in use. */
export const BLENDER_MINIMUM_VERSION = { major: 4, minor: 2 } as const;
export const BLENDER_MINIMUM_VERSION_LABEL =
  `${BLENDER_MINIMUM_VERSION.major}.${BLENDER_MINIMUM_VERSION.minor}` as const;

/** Blender's own render engine names, which stay English. */
export const formatBlenderEngineName = (engine: string) =>
  engine === "CYCLES"
    ? "Cycles"
    : engine.startsWith("BLENDER_EEVEE")
      ? "EEVEE"
      : engine === "BLENDER_WORKBENCH"
        ? "Workbench"
        : engine;

/** A Camera Render that runs longer than this is stopped. */
export const BLENDER_RENDER_TIMEOUT_SECONDS = 5 * 60;
/** An animation render that runs longer than this is stopped. */
export const BLENDER_ANIMATION_TIMEOUT_SECONDS = 30 * 60;
/** Hard upper bound on frames rendered into one preview animation. */
export const BLENDER_ANIMATION_MAX_FRAMES = 1000;

/** Where the probed executable came from: the environment's override, PATH, or a standard install. */
export const BlenderExecutableSource = Schema.Literals(["override", "path", "standard-install"]);
export type BlenderExecutableSource = typeof BlenderExecutableSource.Type;

export const BlenderProbeFailure = Schema.Literals([
  "spawn-failed",
  "timed-out",
  "nonzero-exit",
  "unrecognized-output",
]);
export type BlenderProbeFailure = typeof BlenderProbeFailure.Type;

const probedExecutable = {
  executablePath: TrimmedNonEmptyString,
  source: BlenderExecutableSource,
};

/** Availability of Blender on one environment, from a bounded `--version` probe. */
export const BlenderStatus = Schema.Union([
  /** Off: the executable Blender would use, found without running it, and its last probed version. */
  Schema.TaggedStruct("Disabled", {
    executablePath: Schema.optionalKey(TrimmedNonEmptyString),
    version: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.TaggedStruct("NotFound", {
    source: Schema.Literals(["override", "detection"]),
  }),
  /** `version` reads as Blender prints it, such as `5.2.3 LTS`. */
  Schema.TaggedStruct("Available", { ...probedExecutable, version: TrimmedNonEmptyString }),
  Schema.TaggedStruct("Unsupported", {
    ...probedExecutable,
    version: TrimmedNonEmptyString,
    minimumVersion: TrimmedNonEmptyString,
  }),
  Schema.TaggedStruct("ProbeFailed", {
    ...probedExecutable,
    reason: BlenderProbeFailure,
    exitCode: Schema.optionalKey(Schema.Number),
  }),
]);
export type BlenderStatus = typeof BlenderStatus.Type;

export const BlenderGetStatusInput = Schema.Struct({
  /** Probes again instead of answering from the last probe of the same executable. */
  refresh: Schema.optionalKey(Schema.Boolean),
});
export type BlenderGetStatusInput = typeof BlenderGetStatusInput.Type;

/** A path inside the thread's workspace, relative to its root. */
const BlenderWorkspacePath = TrimmedNonEmptyString.check(Schema.isMaxLength(1024));

export const BlenderJobId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("BlenderJobId"),
);
export type BlenderJobId = typeof BlenderJobId.Type;

/** A `.blend` file in the thread's workspace. */
export const BlenderSceneInput = Schema.Struct({
  threadId: ThreadId,
  path: BlenderWorkspacePath,
});
export type BlenderSceneInput = typeof BlenderSceneInput.Type;

export const BlenderOpenSceneInput = Schema.Struct({
  ...BlenderSceneInput.fields,
  /** Starts a new export when this version's last one failed. */
  retry: Schema.optionalKey(Schema.Boolean),
});
export type BlenderOpenSceneInput = typeof BlenderOpenSceneInput.Type;

/** What a `.blend` shows while Blender stays off: its size and whether it saved a thumbnail. */
export const BlenderSceneFile = Schema.Struct({
  bytes: NonNegativeInt,
  thumbnail: Schema.Boolean,
});
export type BlenderSceneFile = typeof BlenderSceneFile.Type;

/** `preview` is a GLB the viewer shows; `render` is a still PNG; `animation` is an MP4 video. */
export const BlenderJobOutput = Schema.Literals(["preview", "render", "animation"]);
export type BlenderJobOutput = typeof BlenderJobOutput.Type;

/** Outputs a client Camera Render request can ask Blender to produce. */
export const BlenderRenderOutput = Schema.Literals(["render", "animation"]);
export type BlenderRenderOutput = typeof BlenderRenderOutput.Type;

export const BlenderRenderSceneInput = Schema.Struct({
  ...BlenderSceneInput.fields,
  /** Defaults to a still `"render"` PNG when omitted. */
  output: Schema.optionalKey(BlenderRenderOutput),
});
export type BlenderRenderSceneInput = typeof BlenderRenderSceneInput.Type;

/** Animation range and rate of an animated `.blend` scene. */
export const BlenderSceneAnimation = Schema.Struct({
  frameStart: Schema.Int,
  frameEnd: Schema.Int,
  fps: Schema.Number,
  frameCount: NonNegativeInt,
});
export type BlenderSceneAnimation = typeof BlenderSceneAnimation.Type;

export const BlenderJobRef = Schema.Struct({ threadId: ThreadId, jobId: BlenderJobId });
export type BlenderJobRef = typeof BlenderJobRef.Type;

export const BlenderSubscribeJobsInput = Schema.Struct({ threadId: ThreadId });
export type BlenderSubscribeJobsInput = typeof BlenderSubscribeJobsInput.Type;

export const BlenderJobFailureReason = Schema.Literals([
  "unavailable",
  "spawn-failed",
  "script-error",
  "no-camera",
  "too-many-frames",
  "timed-out",
  "output-missing",
  "output-too-large",
]);
export type BlenderJobFailureReason = typeof BlenderJobFailureReason.Type;

/**
 * One job's state. `sequence` orders jobs on the environment; a preview is `current` while no
 * later job of the same thread and scene has published one.
 */
export const BlenderJob = Schema.Struct({
  id: BlenderJobId,
  threadId: ThreadId,
  sequence: NonNegativeInt,
  input: Schema.String,
  outputs: Schema.Array(BlenderJobOutput),
  createdAt: Schema.Number,
  startedAt: Schema.optionalKey(Schema.Number),
  finishedAt: Schema.optionalKey(Schema.Number),
  status: Schema.Literals(["queued", "running", "succeeded", "failed", "cancelled"]),
  /** A render's progress from 0 to 1, when the render engine reports samples. */
  progress: Schema.optionalKey(Schema.Number),
  result: Schema.optionalKey(
    Schema.Struct({
      preview: Schema.optionalKey(
        Schema.Struct({ bytes: NonNegativeInt, current: Schema.Boolean, revision: NonNegativeInt }),
      ),
      render: Schema.optionalKey(Schema.Struct({ bytes: NonNegativeInt })),
      animation: Schema.optionalKey(
        Schema.Struct({ bytes: NonNegativeInt, frames: NonNegativeInt, fps: Schema.Number }),
      ),
      /** Scene facts for the file subheader. */
      scene: Schema.optionalKey(
        Schema.Struct({
          objectCount: NonNegativeInt,
          renderEngine: Schema.String,
          animation: Schema.optionalKey(BlenderSceneAnimation),
        }),
      ),
    }),
  ),
  failure: Schema.optionalKey(
    Schema.Struct({
      reason: BlenderJobFailureReason,
      message: Schema.String,
      exitCode: Schema.optionalKey(Schema.Number),
    }),
  ),
  /** `replaced`: an automatic preview export the file's newer version superseded. */
  cancelledBy: Schema.optionalKey(Schema.Literals(["request", "thread-stopped", "replaced"])),
});
export type BlenderJob = typeof BlenderJob.Type;

export const isBlenderJobTerminal = (job: Pick<BlenderJob, "status">) =>
  job.status === "succeeded" || job.status === "failed" || job.status === "cancelled";

export function blenderRenderFileName(sceneName: string, output: BlenderRenderOutput): string {
  const stem = sceneName.replace(/\.blend$/i, "") || "scene";
  return output === "animation" ? `camera-animation-${stem}.mp4` : `camera-render-${stem}.png`;
}

/** Derives viewport/render state for one `.blend` scene from its thread job stream. */
export function selectBlenderSceneState(input: {
  readonly jobs: ReadonlyArray<BlenderJob> | null | undefined;
  readonly sceneInput: string;
  readonly openedJob: BlenderJob | undefined;
  readonly selectedRenderKind: BlenderRenderOutput | null;
}) {
  const sceneJobs = input.jobs?.filter((job) => job.input === input.sceneInput) ?? [];
  const exports = sceneJobs.filter((job) => job.outputs.includes("preview"));
  const stillRenders = sceneJobs.filter((job) => job.outputs.includes("render"));
  const animationRenders = sceneJobs.filter((job) => job.outputs.includes("animation"));
  const liveOpened = exports.find((job) => job.id === input.openedJob?.id) ?? input.openedJob;
  const tracked = liveOpened?.cancelledBy === "replaced" ? (exports[0] ?? liveOpened) : liveOpened;
  const currentPreview = exports.find((job) => job.result?.preview?.current);
  const updating = exports.some((job) => !isBlenderJobTerminal(job));
  const previewKey = currentPreview?.result?.preview
    ? `${currentPreview.id}:${currentPreview.result.preview.revision}`
    : null;
  const sceneFacts =
    currentPreview?.result?.scene ??
    stillRenders[0]?.result?.scene ??
    animationRenders[0]?.result?.scene;
  const hasAnimation = sceneFacts?.animation !== undefined || animationRenders.length > 0;
  const latestAnimationSequence = animationRenders[0]?.sequence ?? -1;
  const latestStillSequence = stillRenders[0]?.sequence ?? -1;
  const defaultRenderKind: BlenderRenderOutput =
    hasAnimation && latestAnimationSequence >= latestStillSequence ? "animation" : "render";
  const renderKind: BlenderRenderOutput = hasAnimation
    ? (input.selectedRenderKind ?? defaultRenderKind)
    : "render";
  const activeRenderJob = renderKind === "animation" ? animationRenders[0] : stillRenders[0];
  const tooManyAnimationFrames =
    sceneFacts?.animation !== undefined &&
    sceneFacts.animation.frameCount > BLENDER_ANIMATION_MAX_FRAMES;

  return {
    tracked,
    currentPreview,
    updating,
    previewKey,
    sceneFacts,
    hasAnimation,
    renderKind,
    activeRenderJob,
    autoRenderable: {
      render: stillRenders[0] === undefined,
      animation: animationRenders[0] === undefined && !tooManyAnimationFrames,
    },
  };
}

/** Derives progress, completion, and attachment limit flags for one Camera Render job. */
export function blenderRenderJobState(
  job: BlenderJob | undefined,
  renderKind: BlenderRenderOutput,
  sceneAnimation: BlenderSceneAnimation | undefined,
) {
  const isAnimation = renderKind === "animation";
  const running = job !== undefined && !isBlenderJobTerminal(job);
  const done =
    job?.status === "succeeded" &&
    (isAnimation ? job.result?.animation !== undefined : job.result?.render !== undefined);
  const outputBytes = isAnimation ? job?.result?.animation?.bytes : job?.result?.render?.bytes;
  const maxSendBytes = isAnimation
    ? PROVIDER_SEND_TURN_MAX_FILE_BYTES
    : PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
  const tooLargeToSend = done && outputBytes !== undefined && outputBytes > maxSendBytes;
  const tooManyFrames =
    isAnimation &&
    sceneAnimation !== undefined &&
    sceneAnimation.frameCount > BLENDER_ANIMATION_MAX_FRAMES;
  const percent = Math.round((job?.progress ?? 0) * 100);
  return {
    isAnimation,
    running,
    done,
    outputBytes,
    maxSendBytes,
    tooLargeToSend,
    tooManyFrames,
    percent,
  };
}

/** A thread's retained jobs first, then each job as it changes. */
export const BlenderJobEvent = Schema.Union([
  Schema.TaggedStruct("Snapshot", { jobs: Schema.Array(BlenderJob) }),
  Schema.TaggedStruct("Updated", { job: BlenderJob }),
  Schema.TaggedStruct("Removed", { threadId: ThreadId, jobId: BlenderJobId }),
]);
export type BlenderJobEvent = typeof BlenderJobEvent.Type;

export const BlenderRequestErrorReason = Schema.Literals([
  "disabled",
  "unavailable",
  "thread-not-found",
  "path-not-allowed",
  "file-not-found",
  "too-many-jobs",
  "job-not-found",
]);
export type BlenderRequestErrorReason = typeof BlenderRequestErrorReason.Type;

export class BlenderRequestError extends Schema.TaggedError<BlenderRequestError>()(
  "BlenderRequestError",
  {
    reason: BlenderRequestErrorReason,
    detail: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return this.detail === undefined
      ? `Blender: ${this.reason}.`
      : `Blender: ${this.reason}: ${this.detail}`;
  }
}
