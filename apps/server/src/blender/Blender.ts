import {
  BLENDER_ANIMATION_TIMEOUT_SECONDS,
  BLENDER_MINIMUM_VERSION,
  BLENDER_MINIMUM_VERSION_LABEL,
  BLENDER_RENDER_TIMEOUT_SECONDS,
  BlenderJobId,
  BlenderRequestError,
  BlenderSceneAnimation,
  isBlenderJobTerminal,
  type BlenderExecutableSource,
  type BlenderJob,
  type BlenderJobEvent,
  type BlenderJobFailureReason,
  type BlenderJobOutput,
  type BlenderJobRef,
  type BlenderOpenSceneInput,
  type BlenderProbeFailure,
  type BlenderRenderSceneInput,
  type BlenderRequestErrorReason,
  type BlenderSceneFile,
  type BlenderSceneInput,
  type BlenderStatus,
  type OrchestrationV2DomainEvent,
  type ServerSettingsError,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  BLEND_PREFIX_BYTES,
  decodeBlendPrefix,
  encodeThumbnailPng,
  parseBlendThumbnail,
} from "./blendThumbnail.ts";
import { BLENDER_JOB_SCRIPT } from "./jobScript.ts";

const PROBE_TIMEOUT = "15 seconds";
const PROBE_MAX_OUTPUT_BYTES = 64 * 1024;
// Blender may print startup warnings before its version line.
const VERSION_LINE = /^Blender (\d+)\.(\d+)(?:\.(\d+))?( LTS)?/m;
// The job script re-raises a failure, which `--python-exit-code` turns into this status.
const SCRIPT_FAILURE_EXIT_CODE = 23;
const MARKER_LINE = /^T3_BLENDER_(?:PROGRESS (\d+) (\d+)|PREVIEW (\d+))\r?$/gm;
const MAX_ACTIVE_JOBS = 24;
const MAX_THUMBNAILS = 64;
export const MAX_SCRIPT_TIMEOUT_SECONDS = 30 * 60;
const previewFileName = (revision: number) => `preview-${revision}.glb`;
const RENDER_FILE = "render.png";
const ANIMATION_FILE = "animation.mp4";

/**
 * Thread-scoped Blender integration on this environment; stops jobs when a thread ends
 * and never starts Blender while disabled.
 */
export class Blender extends Context.Service<
  Blender,
  {
    /** Resolves and probes Blender with `--version`; `refresh` probes an accepted one again. */
    readonly status: (options?: {
      readonly refresh?: boolean;
    }) => Effect.Effect<BlenderStatus, ServerSettingsError>;
    /** A workspace `.blend`'s size and whether it saved a thumbnail, read without Blender. */
    readonly readSceneFile: (
      input: BlenderSceneInput,
    ) => Effect.Effect<BlenderSceneFile, BlenderRequestError>;
    /** A PNG of the thumbnail a workspace `.blend` saved, for minting its asset URL. */
    readonly thumbnailFile: (
      input: BlenderSceneInput,
    ) => Effect.Effect<string, BlenderRequestError>;
    /**
     * Reuses the current file version's export unless `retry` redoes a failed one; a newer file
     * starts an export and cancels the superseded one.
     */
    readonly openScene: (
      input: BlenderOpenSceneInput,
    ) => Effect.Effect<BlenderJob, BlenderRequestError | ServerSettingsError>;
    /** Renders the scene's active camera (still PNG or MP4 animation); an unfinished run is reused. */
    readonly renderScene: (
      input: BlenderRenderSceneInput,
    ) => Effect.Effect<BlenderJob, BlenderRequestError | ServerSettingsError>;
    /** Ends a queued or running job and its processes. A finished job is returned unchanged. */
    readonly cancelJob: (ref: BlenderJobRef) => Effect.Effect<BlenderJob, BlenderRequestError>;
    readonly streamThreadJobs: (threadId: ThreadId) => Stream.Stream<BlenderJobEvent>;
    /** Summarizes a workspace `.blend` without changing it. */
    readonly inspect: (
      input: BlenderSceneInput,
    ) => Effect.Effect<SceneInspection, BlenderRequestError | ServerSettingsError>;
    /**
     * Runs agent Python on a private copy of a workspace `.blend` (or a blank scene), and replaces
     * `saveAs` with the result only when the code succeeds.
     */
    readonly runScript: (
      input: BlenderScriptInput,
    ) => Effect.Effect<BlenderJob, BlenderRequestError | ServerSettingsError>;
    /** Exports or renders a workspace `.blend` for an agent, reading it in place. */
    readonly runScene: (
      input: BlenderSceneInput & {
        readonly outputs: ReadonlyArray<BlenderJobOutput>;
        readonly timeoutSeconds?: number | undefined;
      },
    ) => Effect.Effect<BlenderJob, BlenderRequestError | ServerSettingsError>;
    /** A job and what its script printed; `wait` returns once it has finished. */
    readonly jobDetail: (
      ref: BlenderJobRef,
      options?: { readonly wait?: boolean },
    ) => Effect.Effect<BlenderJobDetail, BlenderRequestError>;
    /** Whether the thread opened a `.blend` preview since the server started. */
    readonly hasOpenedScene: (threadId: ThreadId) => boolean;
    /** Each thread the first time it opens a `.blend` preview. */
    readonly sceneOpens: Stream.Stream<ThreadId>;
    /** A retained, complete job output, for minting its asset URL. */
    readonly outputFile: (
      ref: BlenderJobRef & { readonly output: BlenderJobOutput; readonly revision?: number },
    ) => Effect.Effect<string, BlenderRequestError>;
  }
>()("t3/blender/Blender") {}

/** What a `.blend` holds, for agents. Lists at most the first 200 objects. */
export const SceneInspection = Schema.Struct({
  objectCount: Schema.Number,
  renderEngine: Schema.String,
  activeCamera: Schema.NullOr(Schema.String),
  animation: Schema.optionalKey(BlenderSceneAnimation),
  objects: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      type: Schema.String,
      dimensions: Schema.Array(Schema.Number),
      selected: Schema.Boolean,
    }),
  ),
});
export type SceneInspection = typeof SceneInspection.Type;

/** Agent Python, inline or a workspace `.py`, run on `input` or a blank scene. */
export interface BlenderScriptInput {
  readonly threadId: ThreadId;
  /** A workspace `.blend`; missing or absent starts from a blank scene. */
  readonly input?: string | undefined;
  readonly code: { readonly inline: string } | { readonly file: string };
  /** A workspace `.blend` replaced with the result on success. */
  readonly saveAs?: string | undefined;
  readonly outputs: ReadonlyArray<BlenderJobOutput>;
  readonly timeoutSeconds?: number | undefined;
}

export interface BlenderJobDetail {
  readonly job: BlenderJob;
  /** The end of what a script printed. */
  readonly log?: string;
  /** The workspace path a script saved, relative to its root. */
  readonly saved?: string;
}

/** A thread that ended or was stopped; `forget` also drops its retained outputs. */
export interface BlenderThreadStop {
  readonly threadId: ThreadId;
  readonly forget: boolean;
  /** A Stop ends only jobs agents started; the thread's previews stay. */
  readonly agentJobsOnly?: boolean;
}

/** What jobs need from orchestration. */
export interface BlenderThreads {
  /** The workspace root of a live thread, or null when it is unknown, archived or deleted. */
  readonly workspaceRoot: (threadId: ThreadId) => Effect.Effect<string | null>;
  readonly stops: Stream.Stream<BlenderThreadStop>;
}

export interface BlenderLimits {
  readonly runningJobs: number;
  /** Queued and running jobs one thread may have. */
  readonly activeJobsPerThread: number;
  /** Finished jobs kept per thread; older ones and their outputs are removed. */
  readonly retainedJobsPerThread: number;
  readonly outputBytes: number;
  readonly logBytes: number;
  readonly exportTimeout: Duration.Input;
  readonly renderTimeout: Duration.Input;
  readonly animationTimeout: Duration.Input;
}

const DEFAULT_LIMITS: BlenderLimits = {
  runningJobs: 2,
  activeJobsPerThread: 8,
  retainedJobsPerThread: 10,
  outputBytes: 512 * 1024 * 1024,
  logBytes: 1024 * 1024,
  exportTimeout: "10 minutes",
  renderTimeout: `${BLENDER_RENDER_TIMEOUT_SECONDS} seconds`,
  animationTimeout: `${BLENDER_ANIMATION_TIMEOUT_SECONDS} seconds`,
};

const SceneSummary = Schema.Struct({
  objectCount: Schema.Number,
  renderEngine: Schema.String,
  animation: Schema.optionalKey(BlenderSceneAnimation),
});
const JobReport = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    previewRevision: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    animation: Schema.optionalKey(Schema.Struct({ frames: Schema.Number, fps: Schema.Number })),
    scene: Schema.optionalKey(SceneSummary),
    inspection: Schema.optionalKey(SceneInspection),
    log: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    reason: Schema.optionalKey(Schema.Literals(["no-camera", "too-many-frames"])),
    message: Schema.String,
    log: Schema.optionalKey(Schema.String),
  }),
]);
const decodeJobReport = Schema.decodeUnknownOption(Schema.fromJsonString(JobReport));
const JobSpec = Schema.Struct({
  resultPath: Schema.String,
  outputDir: Schema.String,
  outputs: Schema.Array(Schema.String),
  mode: Schema.Literals(["scene", "inspect", "script"]),
  blankPath: Schema.optionalKey(Schema.String),
  codePath: Schema.optionalKey(Schema.String),
  codeName: Schema.optionalKey(Schema.String),
  savePath: Schema.optionalKey(Schema.String),
});
type JobSpec = typeof JobSpec.Type;
const encodeJobSpec = Schema.encodeEffect(Schema.fromJsonString(JobSpec));

const requestError = (reason: BlenderRequestErrorReason, detail?: string) =>
  new BlenderRequestError({ reason, ...(detail === undefined ? {} : { detail }) });

const sceneTarget = (threadId: ThreadId, file: string) => `${threadId}\u0000${file}`;
const sceneSourceVersion = (version: string, executablePath: string) =>
  `${version}\u0000${executablePath}`;

/** The thread end, if any, a domain event means for its Blender jobs. */
export const threadStopFromEvent = (
  event: OrchestrationV2DomainEvent,
): BlenderThreadStop | null => {
  switch (event.type) {
    case "thread.archived":
      return { threadId: event.threadId, forget: false };
    case "thread.deleted":
      return { threadId: event.threadId, forget: true };
    case "run.updated":
      return event.payload.status === "interrupted"
        ? { threadId: event.threadId, forget: false, agentJobsOnly: true }
        : null;
    default:
      return null;
  }
};

interface ResolvedExecutable {
  readonly executablePath: string;
  readonly source: BlenderExecutableSource;
}

const versionAtLeast = (major: number, minor: number) =>
  major > BLENDER_MINIMUM_VERSION.major ||
  (major === BLENDER_MINIMUM_VERSION.major && minor >= BLENDER_MINIMUM_VERSION.minor);

/** Standard install locations after PATH, most specific first. */
const standardInstallCandidates = Effect.fn("Blender.standardInstallCandidates")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  switch (platform) {
    case "darwin":
      return [
        "/Applications/Blender.app/Contents/MacOS/Blender",
        path.join(home, "Applications", "Blender.app", "Contents", "MacOS", "Blender"),
      ];
    case "win32": {
      // Installers put each release in its own "Blender X.Y" folder; prefer the newest.
      const roots = [env.ProgramFiles, env["ProgramFiles(x86)"]].flatMap((root) =>
        root ? [path.join(root, "Blender Foundation")] : [],
      );
      const candidates: string[] = [];
      for (const root of roots) {
        const releases = (yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => [])))
          .flatMap((name) => {
            const match = /^Blender (\d+)\.(\d+)$/.exec(name);
            return match ? [{ name, major: Number(match[1]), minor: Number(match[2]) }] : [];
          })
          .toSorted((a, b) => b.major - a.major || b.minor - a.minor);
        candidates.push(...releases.map(({ name }) => path.join(root, name, "blender.exe")));
      }
      return candidates;
    }
    default:
      return [
        "/snap/bin/blender",
        "/var/lib/flatpak/exports/bin/org.blender.Blender",
        path.join(home, ".local", "share", "flatpak", "exports", "bin", "org.blender.Blender"),
        "/opt/blender/blender",
      ];
  }
});

/** An override is used as given and never falls back to detection. */
const resolveExecutable = Effect.fn("Blender.resolveExecutable")(function* (override: string) {
  if (override.length > 0) {
    const executablePath = yield* resolveCommandPath(override);
    return executablePath === null
      ? null
      : ({ executablePath, source: "override" } satisfies ResolvedExecutable);
  }
  const onPath = yield* resolveCommandPath("blender");
  if (onPath !== null)
    return { executablePath: onPath, source: "path" } satisfies ResolvedExecutable;
  for (const candidate of yield* standardInstallCandidates()) {
    const executablePath = yield* resolveCommandPath(candidate);
    if (executablePath !== null) {
      return { executablePath, source: "standard-install" } satisfies ResolvedExecutable;
    }
  }
  return null;
});

interface JobEntry {
  job: BlenderJob;
  /** Private to this job: `work` holds its inputs, `out` its outputs. */
  readonly dir: string;
  /** The thread and canonical scene file; jobs with the same target replace each other's preview. */
  readonly target: string;
  /**
   * The scene file's modification time and size the preview shows, and the Blender run. A script
   * job has none until it saves, so a preview export never reuses one that failed.
   */
  sourceVersion: string;
  readonly done: Deferred.Deferred<BlenderJob>;
  fiber: Fiber.Fiber<void> | undefined;
  /** Set once the job commits to succeeding; cancelling then waits for the result instead. */
  finishing: boolean;
  readonly startedBy: "client" | "agent";
  readonly timeout: Duration.Input;
  /** A script's private copy of its input and the file it saves before replacing the target. */
  readonly scratch: ReadonlyArray<string>;
  readonly save:
    | { readonly staging: string; readonly target: string; readonly relative: string }
    | undefined;
  /** The preview revisions published so far, newest last. */
  readonly previews: Array<number>;
  log: string | undefined;
  inspection: SceneInspection | undefined;
}

/** What Blender opens for a job, and from where. */
interface JobLaunch {
  readonly executablePath: string;
  /** The `.blend` Blender opens; none starts from Blender's default scene. */
  readonly blendFile: string | undefined;
  readonly root: string;
}

const make = Effect.fn("Blender.make")(function* (options: {
  readonly threads: BlenderThreads;
  readonly rootDir: string;
  readonly limits: BlenderLimits;
}) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const hostEnv = yield* HostProcess.Environment;
  const layerScope = yield* Scope.Scope;
  const { threads, limits } = options;
  // Probes start on client request, so concurrent reads share one Blender process at a time.
  const probeLock = yield* Semaphore.make(1);
  const jobSlots = yield* Semaphore.make(limits.runningJobs);
  const staging = yield* Semaphore.make(1);
  const updates = yield* PubSub.unbounded<Exclude<BlenderJobEvent, { _tag: "Snapshot" }>>();
  const publishUpdate = (job: BlenderJob) => PubSub.publish(updates, { _tag: "Updated", job });
  const jobs = new Map<BlenderJobId, JobEntry>();
  // The last probe of each executable, so reads do not start Blender again until a refresh.
  const probed = new Map<string, BlenderStatus>();
  const currentPreview = new Map<string, number>();
  // Threads that opened a `.blend` preview, which lists Blender's tools to agents that cannot search.
  const openedScenes = new Set<ThreadId>();
  const firstOpens = yield* PubSub.unbounded<ThreadId>();
  // Thumbnail PNGs by scene file and version, so a changed thumbnail gets a new file and URL.
  const thumbnails = new Map<string, string>();
  let sequence = 0;

  // Jobs live only in memory, so outputs of an earlier server run have no owner.
  const jobsDir = path.join(options.rootDir, "jobs");
  const thumbnailsDir = path.join(options.rootDir, "thumbnails");
  const userDir = path.join(options.rootDir, "user");
  const scriptPath = path.join(options.rootDir, "t3_blender_job.py");
  yield* fs.remove(jobsDir, { recursive: true, force: true }).pipe(Effect.ignore);
  yield* fs.remove(thumbnailsDir, { recursive: true, force: true }).pipe(Effect.ignore);
  yield* Effect.all([
    fs.makeDirectory(jobsDir, { recursive: true, mode: 0o700 }),
    fs.makeDirectory(thumbnailsDir, { recursive: true, mode: 0o700 }),
    fs.makeDirectory(userDir, { recursive: true, mode: 0o700 }),
  ]).pipe(Effect.ignore);
  yield* fs.writeFileString(scriptPath, BLENDER_JOB_SCRIPT, { mode: 0o600 }).pipe(Effect.ignore);
  // Keeps Blender off the user's own preferences and add-ons.
  const blenderEnv = {
    BLENDER_USER_CONFIG: path.join(userDir, "config"),
    BLENDER_USER_SCRIPTS: path.join(userDir, "scripts"),
    BLENDER_USER_DATAFILES: path.join(userDir, "datafiles"),
  };
  const host = (effect: ReturnType<typeof resolveExecutable>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, hostEnv),
    );

  const probe = Effect.fn("Blender.probe")(function* (resolved: ResolvedExecutable) {
    const failed = (reason: BlenderProbeFailure, exitCode?: number): BlenderStatus => ({
      _tag: "ProbeFailed",
      ...resolved,
      reason,
      ...(exitCode === undefined ? {} : { exitCode }),
    });
    const output = yield* runner
      .run({
        command: resolved.executablePath,
        args: ["--version"],
        timeout: PROBE_TIMEOUT,
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: PROBE_MAX_OUTPUT_BYTES,
        outputMode: "truncate",
      })
      .pipe(
        Effect.tapError((error) => Effect.logInfo("Blender probe failed", { tag: error._tag })),
        Effect.option,
      );
    if (Option.isNone(output)) return failed("spawn-failed");
    const { timedOut, code, stdout } = output.value;
    if (timedOut) return failed("timed-out");
    if (code !== 0) return failed("nonzero-exit", code === null ? undefined : Number(code));
    const match = VERSION_LINE.exec(stdout);
    if (match === null) return failed("unrecognized-output");
    const [, major = "", minor = "", patch, lts] = match;
    const version = `${[major, minor, ...(patch === undefined ? [] : [patch])].join(".")}${lts ?? ""}`;
    return versionAtLeast(Number(major), Number(minor))
      ? ({ _tag: "Available", ...resolved, version } satisfies BlenderStatus)
      : ({
          _tag: "Unsupported",
          ...resolved,
          version,
          minimumVersion: BLENDER_MINIMUM_VERSION_LABEL,
        } satisfies BlenderStatus);
  });

  const status = Effect.fn("Blender.status")(function* (statusOptions?: {
    readonly refresh?: boolean;
  }) {
    const { blender } = yield* settings.getSettings;
    const resolved = yield* host(resolveExecutable(blender.executablePath));
    if (!blender.enabled) {
      // Finding the file runs nothing; the version is only ever one an earlier probe read.
      const known = resolved === null ? undefined : probed.get(resolved.executablePath);
      return {
        _tag: "Disabled",
        ...(resolved === null ? {} : { executablePath: resolved.executablePath }),
        ...(known?._tag === "Available" || known?._tag === "Unsupported"
          ? { version: known.version }
          : {}),
      } satisfies BlenderStatus;
    }
    if (resolved === null) {
      return {
        _tag: "NotFound",
        source: blender.executablePath.length > 0 ? "override" : "detection",
      } satisfies BlenderStatus;
    }
    return yield* probeLock.withPermit(
      Effect.gen(function* () {
        const known = probed.get(resolved.executablePath);
        if (
          statusOptions?.refresh !== true &&
          known !== undefined &&
          (known._tag === "Available" ||
            known._tag === "Unsupported" ||
            known._tag === "ProbeFailed") &&
          known.source === resolved.source
        ) {
          return known;
        }
        const result = yield* probe(resolved);
        probed.set(resolved.executablePath, result);
        return result;
      }),
    );
  });

  const executableForJobs = status().pipe(
    Effect.flatMap((current) => {
      switch (current._tag) {
        case "Available":
          return Effect.succeed(current.executablePath);
        case "Disabled":
          return Effect.fail(requestError("disabled"));
        default:
          return Effect.fail(requestError("unavailable", current._tag));
      }
    }),
  );

  const realPath = (file: string) =>
    fs.realPath(file).pipe(Effect.option, Effect.map(Option.getOrNull));

  const threadRoot = Effect.fn("Blender.threadRoot")(function* (threadId: ThreadId) {
    const root = yield* threads.workspaceRoot(threadId);
    const canonical = root === null ? null : yield* realPath(root);
    if (canonical === null) return yield* requestError("thread-not-found");
    return canonical;
  });

  const fileVersion = (info: FileSystem.File.Info) =>
    `${Option.getOrUndefined(info.mtime)?.getTime()}:${info.size}`;

  /** A workspace file of this kind, after links; never one outside the root. */
  const workspaceFile = Effect.fn("Blender.workspaceFile")(function* (
    root: string,
    relative: string,
    extension: ".blend" | ".py",
  ) {
    const file = yield* realPath(path.resolve(root, relative));
    if (file === null) return null;
    if (!isWithinRoot(path, file, root) || path.extname(file).toLowerCase() !== extension) {
      return yield* requestError("path-not-allowed", relative);
    }
    const info = yield* fs.stat(file).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") {
      return yield* requestError("file-not-found", relative);
    }
    return { file, bytes: Number(info.value.size), version: fileVersion(info.value) };
  });

  /** A `.blend` inside the thread's workspace, after links; never a path that escapes it. */
  const sceneFile = Effect.fn("Blender.sceneFile")(function* (input: BlenderSceneInput) {
    const root = yield* threadRoot(input.threadId);
    const found = yield* workspaceFile(root, input.path, ".blend");
    if (found === null) return yield* requestError("file-not-found", input.path);
    return { root, ...found };
  });

  const readThumbnail = (file: string) =>
    fs.open(file).pipe(
      Effect.flatMap((handle) => handle.readAlloc(BLEND_PREFIX_BYTES)),
      Effect.scoped,
      Effect.map((read) => {
        const prefix = Option.isSome(read) ? decodeBlendPrefix(read.value) : null;
        return prefix === null ? null : parseBlendThumbnail(prefix);
      }),
      Effect.orElseSucceed(() => null),
    );

  const readSceneFile = Effect.fn("Blender.readSceneFile")(function* (input: BlenderSceneInput) {
    const scene = yield* sceneFile(input);
    const thumbnail = yield* readThumbnail(scene.file);
    return { bytes: scene.bytes, thumbnail: thumbnail !== null } satisfies BlenderSceneFile;
  });

  const thumbnailFile = Effect.fn("Blender.thumbnailFile")(function* (input: BlenderSceneInput) {
    const scene = yield* sceneFile(input);
    const key = `${scene.file}\u0000${scene.version}`;
    const known = thumbnails.get(key);
    if (known !== undefined) return known;
    const thumbnail = yield* readThumbnail(scene.file);
    if (thumbnail === null) return yield* requestError("file-not-found", "thumbnail");
    const target = path.join(thumbnailsDir, `${yield* random.uuidV4()}.png`);
    yield* fs
      .writeFile(target, encodeThumbnailPng(thumbnail), { mode: 0o600 })
      .pipe(Effect.mapError(() => requestError("file-not-found", "thumbnail")));
    thumbnails.set(key, target);
    for (const [oldest, file] of thumbnails) {
      if (thumbnails.size <= MAX_THUMBNAILS) break;
      thumbnails.delete(oldest);
      yield* fs.remove(file, { force: true }).pipe(Effect.ignore);
    }
    return target;
  });

  const readReport = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.option,
      Effect.map((text) => Option.flatMap(text, decodeJobReport)),
    );

  const lastLines = (text: string) => text.trim().split(/\r?\n/).slice(-5).join("\n").slice(-1000);

  const removeDir = (dir: string) =>
    fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);

  /** Keeps the newest finished jobs of a thread and removes the rest with their outputs. */
  const retain = Effect.fn("Blender.retain")(function* (threadId: ThreadId) {
    const isCurrent = (entry: JobEntry) => entry.job.result?.preview?.current === true;
    const expired = [...jobs.values()]
      .filter((entry) => entry.job.threadId === threadId && isBlenderJobTerminal(entry.job))
      .toSorted(
        (a, b) => Number(isCurrent(b)) - Number(isCurrent(a)) || b.job.sequence - a.job.sequence,
      )
      .slice(limits.retainedJobsPerThread);
    for (const entry of expired) {
      jobs.delete(entry.job.id);
      yield* PubSub.publish(updates, {
        _tag: "Removed",
        threadId: entry.job.threadId,
        jobId: entry.job.id,
      });
      if (currentPreview.get(entry.target) === entry.job.sequence) {
        currentPreview.delete(entry.target);
      }
      yield* removeDir(entry.dir);
    }
  });

  const publishJob = Effect.fn("Blender.publishJob")(function* (
    entry: JobEntry,
    patch: Partial<BlenderJob>,
  ) {
    entry.job = { ...entry.job, ...patch };
    if (jobs.has(entry.job.id)) yield* publishUpdate(entry.job);
    if (isBlenderJobTerminal(entry.job)) yield* retain(entry.job.threadId);
  });

  const now = Effect.map(DateTime.now, DateTime.toEpochMillis);

  const failJob = Effect.fn("Blender.failJob")(function* (
    entry: JobEntry,
    reason: BlenderJobFailureReason,
    message: string,
    exitCode?: number,
  ) {
    if (entry.job.status !== "running") return;
    yield* publishJob(entry, {
      status: "failed",
      finishedAt: yield* now,
      failure: { reason, message, ...(exitCode === undefined ? {} : { exitCode }) },
    });
  });

  /** The size of an output, or null when it is missing or not what it claims. */
  const checkOutput = Effect.fn("Blender.checkOutput")(function* (
    output: BlenderJobOutput,
    file: string,
  ) {
    const info = yield* fs.stat(file).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") return null;
    const bytes = Number(info.value.size);
    if (bytes > limits.outputBytes) return bytes;
    const header = yield* fs.open(file).pipe(
      Effect.flatMap((handle) => handle.readAlloc(output === "preview" ? 12 : 8)),
      Effect.scoped,
      Effect.map(Option.map((read) => Buffer.from(read))),
      Effect.orElseSucceed(Option.none<Buffer>),
    );
    if (Option.isNone(header)) return null;
    const data = header.value;
    const complete =
      output === "preview"
        ? data.length === 12 &&
          data.toString("ascii", 0, 4) === "glTF" &&
          data.readUInt32LE(4) === 2 &&
          data.readUInt32LE(8) === bytes
        : output === "animation"
          ? data.length >= 8 && data.toString("ascii", 4, 8) === "ftyp"
          : data.toString("hex") === "89504e470d0a1a0a";
    return complete ? bytes : null;
  });

  /** Marks this job's preview current unless a later job of the same scene already published. */
  const publishPreview = Effect.fn("Blender.publishPreview")(function* (
    entry: JobEntry,
    bytes: number,
    revision: number,
  ) {
    const previousSequence = currentPreview.get(entry.target);
    const current = previousSequence === undefined || previousSequence <= entry.job.sequence;
    if (!current) return { bytes, current, revision };
    currentPreview.set(entry.target, entry.job.sequence);
    const previous = [...jobs.values()].find(
      (other) =>
        other !== entry && other.target === entry.target && other.job.result?.preview?.current,
    );
    const previousPreview = previous?.job.result?.preview;
    if (previous !== undefined && previousPreview !== undefined) {
      previous.job = {
        ...previous.job,
        result: { ...previous.job.result, preview: { ...previousPreview, current: false } },
      };
      yield* publishUpdate(previous.job);
    }
    return { bytes, current, revision };
  });

  /**
   * A script that published previews and then failed or stopped hands the viewer back the
   * newest finished preview of its scene, since the file never changed.
   */
  const withdrawPreview = Effect.fn("Blender.withdrawPreview")(function* (entry: JobEntry) {
    const preview = entry.job.result?.preview;
    if (preview?.current !== true) return;
    entry.job = {
      ...entry.job,
      result: { ...entry.job.result, preview: { ...preview, current: false } },
    };
    // Viewers already showing this preview must drop it before its outputs are removed.
    if (jobs.has(entry.job.id)) yield* publishUpdate(entry.job);
    if (currentPreview.get(entry.target) === entry.job.sequence)
      currentPreview.delete(entry.target);
    const fallback = [...jobs.values()]
      .filter(
        (other) =>
          other !== entry &&
          other.target === entry.target &&
          other.job.status === "succeeded" &&
          other.job.result?.preview !== undefined,
      )
      .toSorted((a, b) => b.job.sequence - a.job.sequence)[0];
    const fallbackPreview = fallback?.job.result?.preview;
    if (fallback === undefined || fallbackPreview === undefined) return;
    currentPreview.set(entry.target, fallback.job.sequence);
    fallback.job = {
      ...fallback.job,
      result: { ...fallback.job.result, preview: { ...fallbackPreview, current: true } },
    };
    yield* publishUpdate(fallback.job);
  });

  /** Shows a preview revision a running script published, and drops all but the last two. */
  const receivePreview = Effect.fn("Blender.receivePreview")(
    function* (entry: JobEntry, revision: number) {
      if (entry.job.status !== "running" || entry.previews.includes(revision)) return;
      const bytes = yield* checkOutput(
        "preview",
        path.join(entry.dir, "out", previewFileName(revision)),
      );
      if (bytes === null || bytes > limits.outputBytes || entry.job.status !== "running") return;
      entry.previews.push(revision);
      yield* publishJob(entry, {
        result: { ...entry.job.result, preview: yield* publishPreview(entry, bytes, revision) },
      });
      for (const old of entry.previews.splice(0, Math.max(0, entry.previews.length - 2))) {
        yield* fs.remove(path.join(entry.dir, "out", previewFileName(old)), { force: true });
      }
    },
    (effect) => Effect.ignore(effect),
  );

  /** The size of each output the job promised, or the reason one is unusable. */
  const collectOutputs = Effect.fn("Blender.collectOutputs")(function* (
    entry: JobEntry,
    previewRevision: number | null | undefined,
    animationMeta: { readonly frames: number; readonly fps: number } | undefined,
  ) {
    const out = path.join(entry.dir, "out");
    let preview: { readonly bytes: number; readonly revision: number } | undefined;
    let render: { readonly bytes: number } | undefined;
    let animation:
      | { readonly bytes: number; readonly frames: number; readonly fps: number }
      | undefined;
    for (const output of entry.job.outputs) {
      const revision = output === "preview" ? (previewRevision ?? null) : 0;
      if (revision === null) return "output-missing" as const;
      const fileName =
        output === "preview"
          ? previewFileName(revision)
          : output === "animation"
            ? ANIMATION_FILE
            : RENDER_FILE;
      const bytes = yield* checkOutput(output, path.join(out, fileName));
      if (bytes === null) return "output-missing" as const;
      if (bytes > limits.outputBytes) return "output-too-large" as const;
      if (output === "preview") preview = { bytes, revision };
      else if (output === "animation") {
        if (animationMeta === undefined) return "output-missing" as const;
        animation = { bytes, frames: animationMeta.frames, fps: animationMeta.fps };
      } else render = { bytes };
    }
    return { preview, render, animation };
  });

  /** Replaces the target with what the script saved; the target then shows this job's preview. */
  const commitSave = Effect.fn("Blender.commitSave")(function* (
    entry: JobEntry,
    executablePath: string,
  ) {
    if (entry.save === undefined) return true;
    const { staging: saved, target } = entry.save;
    const info = yield* fs.stat(saved).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File" || Number(info.value.size) === 0) {
      return false;
    }
    const renamed = yield* fs.rename(saved, target).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!renamed) return false;
    const version = yield* fs.stat(target).pipe(Effect.option);
    if (Option.isSome(version)) {
      entry.sourceVersion = sceneSourceVersion(fileVersion(version.value), executablePath);
    }
    return true;
  });

  const runJob = (entry: JobEntry, launch: JobLaunch) =>
    jobSlots
      .withPermit(
        Effect.gen(function* () {
          if (entry.job.status !== "queued") return;
          // A job may wait for a slot while Blender is turned off; it must not start then.
          const enabled = yield* settings.getSettings.pipe(
            Effect.map(({ blender }) => blender.enabled),
            Effect.orElseSucceed(() => false),
          );
          if (!enabled) {
            return yield* publishJob(entry, {
              status: "failed",
              finishedAt: yield* now,
              failure: { reason: "unavailable", message: "Blender previews are turned off." },
            });
          }
          yield* publishJob(entry, { status: "running", startedAt: yield* now });
          const work = path.join(entry.dir, "work");
          const rendering =
            entry.job.outputs.includes("render") || entry.job.outputs.includes("animation");
          let tail = "";
          const progress = yield* Queue.sliding<number>(1);
          const previews = yield* Queue.sliding<number>(1);
          const receiveProgress = Stream.fromQueue(progress).pipe(
            Stream.runForEach((value) =>
              entry.job.status === "running" && value > (entry.job.progress ?? -1)
                ? publishJob(entry, { progress: value })
                : Effect.void,
            ),
            Effect.andThen(Effect.never),
          );
          const receivePreviews = Stream.fromQueue(previews).pipe(
            Stream.runForEach((revision) => receivePreview(entry, revision)),
            Effect.andThen(Effect.never),
          );
          const output = yield* runner
            .run({
              command: launch.executablePath,
              args: [
                "--background",
                "--factory-startup",
                "--disable-autoexec",
                // Opened where it lies (or as a private copy beside it), so `//` paths resolve.
                ...(launch.blendFile === undefined ? [] : [launch.blendFile]),
                "--python-exit-code",
                String(SCRIPT_FAILURE_EXIT_CODE),
                "--python",
                scriptPath,
                "--",
                path.join(work, "spec.json"),
              ],
              cwd: launch.root,
              env: blenderEnv,
              timeout: entry.timeout,
              timeoutBehavior: "timedOutResult",
              maxOutputBytes: limits.logBytes,
              outputMode: "truncate",
              onStdoutChunk: (chunk: Uint8Array) => {
                const text = tail + Buffer.from(chunk).toString("utf8");
                const end = text.lastIndexOf("\n") + 1;
                for (const match of text.slice(0, end).matchAll(MARKER_LINE)) {
                  if (match[3] !== undefined) {
                    Queue.offerUnsafe(previews, Number(match[3]));
                    continue;
                  }
                  const total = Number(match[2]);
                  if (!rendering || total <= 0) continue;
                  // Whole percents, so a long render sends at most 100 updates.
                  Queue.offerUnsafe(
                    progress,
                    Math.min(1, Math.floor((Number(match[1]) / total) * 100) / 100),
                  );
                }
                tail = text.slice(end).slice(-64);
              },
            })
            .pipe(
              Effect.option,
              Effect.raceFirst(receiveProgress),
              Effect.raceFirst(receivePreviews),
            );
          if (Option.isNone(output)) {
            return yield* failJob(entry, "spawn-failed", "Blender did not start.");
          }
          if (output.value.timedOut) {
            return yield* failJob(entry, "timed-out", "Blender took too long and was stopped.");
          }
          const report = yield* readReport(path.join(work, "result.json"));
          if (Option.isSome(report)) entry.log = report.value.log || undefined;
          const exitCode = output.value.code === null ? undefined : Number(output.value.code);
          if (
            Option.isSome(report) &&
            !report.value.ok &&
            (report.value.reason === "no-camera" || report.value.reason === "too-many-frames")
          ) {
            return yield* failJob(entry, report.value.reason, report.value.message);
          }
          if (exitCode !== 0 || Option.isNone(report) || !report.value.ok) {
            const message =
              Option.isSome(report) && !report.value.ok
                ? report.value.message
                : lastLines(output.value.stderr || output.value.stdout) || "Blender failed.";
            return yield* failJob(entry, "script-error", message, exitCode);
          }
          const { scene, inspection, previewRevision, animation: animationMeta } = report.value;
          entry.inspection = inspection;
          const outputs = yield* collectOutputs(entry, previewRevision, animationMeta);
          if (outputs === "output-missing") {
            return yield* failJob(entry, outputs, "Blender wrote no complete output.");
          }
          if (outputs === "output-too-large") {
            return yield* failJob(entry, outputs, "Blender's output is too large.");
          }
          yield* Effect.uninterruptible(
            // Under the staging lock, so opening the saved scene reuses this job's preview.
            staging.withPermit(
              Effect.gen(function* () {
                if (entry.job.status !== "running") return;
                entry.finishing = true;
                if (!(yield* commitSave(entry, launch.executablePath))) {
                  entry.finishing = false;
                  return yield* failJob(
                    entry,
                    "output-missing",
                    "Blender could not save the scene.",
                  );
                }
                yield* publishJob(entry, {
                  status: "succeeded",
                  finishedAt: yield* now,
                  ...(rendering ? { progress: 1 } : {}),
                  result: {
                    ...(outputs.render === undefined ? {} : { render: outputs.render }),
                    ...(outputs.animation === undefined ? {} : { animation: outputs.animation }),
                    ...(outputs.preview === undefined
                      ? {}
                      : {
                          preview: yield* publishPreview(
                            entry,
                            outputs.preview.bytes,
                            outputs.preview.revision,
                          ),
                        }),
                    ...(scene === undefined ? {} : { scene }),
                  },
                });
              }),
            ),
          );
        }),
      )
      .pipe(
        // Waiters resume after the process exits and only complete outputs remain.
        Effect.ensuring(
          Effect.suspend(() =>
            Effect.gen(function* () {
              for (const file of entry.scratch) {
                yield* fs.remove(file, { force: true }).pipe(Effect.ignore);
              }
              if (entry.job.status === "succeeded") yield* removeDir(path.join(entry.dir, "work"));
              else {
                yield* withdrawPreview(entry);
                yield* removeDir(entry.dir);
              }
              yield* Deferred.succeed(entry.done, entry.job);
            }),
          ),
        ),
      );

  interface QueueRequest {
    readonly threadId: ThreadId;
    readonly root: string;
    /** The scene file the job's previews belong to; it may not exist yet. */
    readonly sceneFile: string;
    readonly outputs: ReadonlyArray<BlenderJobOutput>;
    readonly executablePath: string;
    readonly sourceVersion: string;
    readonly startedBy: JobEntry["startedBy"];
    readonly timeout: Duration.Input;
    readonly mode: JobSpec["mode"];
    /** The `.blend` Blender opens in place; a script stages its own private copy instead. */
    readonly blendFile?: string | undefined;
    readonly script?: {
      /** The workspace `.blend` the script starts from; none starts from a blank scene. */
      readonly source: string | undefined;
      readonly code: string;
      readonly codeName: string;
      /** Replaced by what the script saves, on success. */
      readonly saveAs: string | undefined;
    };
  }

  /** Hidden beside `file`, so Blender resolves its `//` paths there and a rename stays atomic. */
  const besideScratch = (file: string, id: string, suffix: string) =>
    path.join(
      path.dirname(file),
      `.${path.basename(file, ".blend")}.t3-${id.slice(0, 8)}${suffix}.blend`,
    );

  /** Queues a job; only a script's private copies and save ever touch the workspace. */
  const queueJob = Effect.fn("Blender.queueJob")(function* (request: QueueRequest) {
    const active = [...jobs.values()].filter((entry) => !isBlenderJobTerminal(entry.job));
    if (
      active.length >= MAX_ACTIVE_JOBS ||
      active.filter((entry) => entry.job.threadId === request.threadId).length >=
        limits.activeJobsPerThread
    ) {
      return yield* requestError("too-many-jobs");
    }
    const id = BlenderJobId.make(yield* random.uuidV4());
    const dir = path.join(jobsDir, id);
    const work = path.join(dir, "work");
    const out = path.join(dir, "out");
    const script = request.script;
    const copy =
      script?.source === undefined ? undefined : besideScratch(script.source, id, "-source");
    const save =
      script?.saveAs === undefined
        ? undefined
        : {
            staging: besideScratch(script.saveAs, id, ""),
            target: script.saveAs,
            relative: path.relative(request.root, script.saveAs),
          };
    const scratch = [
      ...(copy === undefined ? [] : [copy, `${copy}1`, `${copy}@`]),
      ...(save === undefined ? [] : [save.staging, `${save.staging}@`]),
    ];
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(work, { recursive: true, mode: 0o700 });
      yield* fs.makeDirectory(out, { recursive: true, mode: 0o700 });
      let scriptSpec:
        | {
            readonly codePath: string;
            readonly codeName: string;
            readonly blankPath?: string;
            readonly savePath?: string;
          }
        | undefined;
      if (script !== undefined) {
        const codePath = path.join(work, "code.py");
        yield* fs.writeFileString(codePath, script.code, { mode: 0o600 });
        if (script.source !== undefined && copy !== undefined) {
          yield* fs.copyFile(script.source, copy);
        }
        scriptSpec = {
          codePath,
          codeName: script.codeName,
          ...(script.source === undefined ? { blankPath: path.join(work, "blank.blend") } : {}),
          ...(save === undefined ? {} : { savePath: save.staging }),
        };
      }
      const spec: JobSpec = {
        resultPath: path.join(work, "result.json"),
        outputDir: out,
        outputs: request.outputs,
        mode: request.mode,
        ...scriptSpec,
      };
      yield* fs.writeFileString(path.join(work, "spec.json"), yield* encodeJobSpec(spec), {
        mode: 0o600,
      });
    }).pipe(
      Effect.onError(() =>
        Effect.andThen(
          Effect.forEach(scratch, (file) => fs.remove(file, { force: true }).pipe(Effect.ignore)),
          removeDir(dir),
        ),
      ),
      Effect.mapError(() => requestError("file-not-found", "Could not stage the scene.")),
    );
    const entry: JobEntry = {
      job: {
        id,
        threadId: request.threadId,
        sequence: sequence++,
        input: path.relative(request.root, request.sceneFile),
        outputs: [...request.outputs],
        createdAt: yield* now,
        status: "queued",
      },
      dir,
      target: sceneTarget(request.threadId, request.sceneFile),
      sourceVersion: request.sourceVersion,
      done: yield* Deferred.make<BlenderJob>(),
      fiber: undefined,
      finishing: false,
      startedBy: request.startedBy,
      timeout: request.timeout,
      scratch,
      save,
      previews: [],
      log: undefined,
      inspection: undefined,
    };
    jobs.set(id, entry);
    yield* publishUpdate(entry.job);
    entry.fiber = yield* runJob(entry, {
      executablePath: request.executablePath,
      blendFile: script === undefined ? request.blendFile : copy,
      root: request.root,
    }).pipe(Effect.forkIn(layerScope, { startImmediately: true }));
    return entry;
  });

  const outputTimeout = (outputs: ReadonlyArray<BlenderJobOutput>): Duration.Input =>
    outputs.includes("animation")
      ? limits.animationTimeout
      : outputs.includes("render")
        ? limits.renderTimeout
        : limits.exportTimeout;

  /** A client's preview export or render of a workspace scene, read in place. */
  const queueSceneJob = (
    input: BlenderSceneInput,
    output: BlenderJobOutput,
    executablePath: string,
    scene: Effect.Success<ReturnType<typeof sceneFile>>,
  ) =>
    queueJob({
      threadId: input.threadId,
      root: scene.root,
      sceneFile: scene.file,
      blendFile: scene.file,
      outputs: [output],
      executablePath,
      sourceVersion: sceneSourceVersion(scene.version, executablePath),
      startedBy: "client",
      timeout: outputTimeout([output]),
      mode: "scene",
    });

  const cancelEntry = Effect.fn("Blender.cancelEntry")(function* (
    entry: JobEntry,
    cancelledBy: NonNullable<BlenderJob["cancelledBy"]>,
  ) {
    if (entry.finishing || isBlenderJobTerminal(entry.job)) {
      yield* Deferred.await(entry.done);
      return entry.job;
    }
    yield* publishJob(entry, { status: "cancelled", cancelledBy, finishedAt: yield* now });
    // Interrupting the job's fiber ends its Blender process tree before this returns.
    if (entry.fiber !== undefined) yield* Fiber.interrupt(entry.fiber);
    yield* Deferred.await(entry.done);
    return entry.job;
  });

  const sceneJobs = (target: string, output: BlenderJobOutput) =>
    [...jobs.values()]
      .filter((entry) => entry.target === target && entry.job.outputs.includes(output))
      .toSorted((a, b) => b.job.sequence - a.job.sequence);

  const openScene = Effect.fn("Blender.openScene")(
    function* (input: BlenderOpenSceneInput) {
      const executablePath = yield* executableForJobs;
      const scene = yield* sceneFile(input);
      if (!openedScenes.has(input.threadId)) {
        openedScenes.add(input.threadId);
        yield* PubSub.publish(firstOpens, input.threadId);
      }
      const target = sceneTarget(input.threadId, scene.file);
      const sourceVersion = sceneSourceVersion(scene.version, executablePath);
      const previews = sceneJobs(target, "preview");
      const reusable = previews.find(
        (entry) =>
          entry.sourceVersion === sourceVersion &&
          entry.job.status !== "cancelled" &&
          (entry.job.status !== "failed" || input.retry !== true),
      );
      if (reusable !== undefined) return { job: reusable.job, replaced: [] };
      // An agent's edit of the scene is never superseded by the viewer's export.
      const replaced = previews.filter(
        (entry) => entry.startedBy === "client" && !isBlenderJobTerminal(entry.job),
      );
      const entry = yield* queueSceneJob(input, "preview", executablePath, scene);
      return { job: entry.job, replaced };
    },
    (effect) => staging.withPermit(effect),
    Effect.tap(({ replaced }) =>
      Effect.forEach(replaced, (entry) => cancelEntry(entry, "replaced"), { discard: true }),
    ),
    Effect.map(({ job }) => job),
  );

  const renderScene = Effect.fn("Blender.renderScene")(
    function* (input: BlenderRenderSceneInput) {
      const executablePath = yield* executableForJobs;
      const scene = yield* sceneFile(input);
      const output = input.output ?? "render";
      const running = sceneJobs(sceneTarget(input.threadId, scene.file), output).find(
        (entry) => !isBlenderJobTerminal(entry.job),
      );
      if (running !== undefined) return running.job;
      return (yield* queueSceneJob(input, output, executablePath, scene)).job;
    },
    (effect) => staging.withPermit(effect),
  );

  const findJob = Effect.fn("Blender.findJob")(function* (ref: BlenderJobRef) {
    const entry = jobs.get(ref.jobId);
    if (entry === undefined || entry.job.threadId !== ref.threadId) {
      return yield* requestError("job-not-found");
    }
    return entry;
  });

  const stopThread = Effect.fn("Blender.stopThread")(function* (stop: BlenderThreadStop) {
    const owned = [...jobs.values()].filter(
      (entry) =>
        entry.job.threadId === stop.threadId &&
        (stop.agentJobsOnly !== true || entry.startedBy === "agent"),
    );
    yield* Effect.forEach(owned, (entry) => cancelEntry(entry, "thread-stopped"), {
      concurrency: "unbounded",
      discard: true,
    });
    if (stop.agentJobsOnly !== true) openedScenes.delete(stop.threadId);
    if (!stop.forget) return;
    for (const entry of owned) {
      jobs.delete(entry.job.id);
      if (currentPreview.get(entry.target) === entry.job.sequence) {
        currentPreview.delete(entry.target);
      }
      yield* removeDir(entry.dir);
    }
  });

  yield* threads.stops.pipe(Stream.runForEach(stopThread), Effect.forkIn(layerScope));

  /** A `.blend` a script may write: an existing workspace file, or a new one in a workspace folder. */
  const writableScene = Effect.fn("Blender.writableScene")(function* (
    root: string,
    relative: string,
  ) {
    const existing = yield* workspaceFile(root, relative, ".blend");
    if (existing !== null) return { file: existing.file, exists: true };
    const requested = path.resolve(root, relative);
    const folder = yield* realPath(path.dirname(requested));
    if (folder === null) return yield* requestError("file-not-found", path.dirname(relative));
    const file = path.join(folder, path.basename(requested));
    if (!isWithinRoot(path, file, root) || path.extname(file).toLowerCase() !== ".blend") {
      return yield* requestError("path-not-allowed", relative);
    }
    return { file, exists: false };
  });

  const timeoutFor = (seconds: number | undefined, fallback: Duration.Input): Duration.Input =>
    seconds === undefined
      ? fallback
      : `${Math.min(Math.max(1, Math.floor(seconds)), MAX_SCRIPT_TIMEOUT_SECONDS)} seconds`;

  const inspect = Effect.fn("Blender.inspect")(function* (input: BlenderSceneInput) {
    const executablePath = yield* executableForJobs;
    const scene = yield* sceneFile(input);
    const entry = yield* staging.withPermit(
      queueJob({
        threadId: input.threadId,
        root: scene.root,
        sceneFile: scene.file,
        blendFile: scene.file,
        outputs: [],
        executablePath,
        sourceVersion: sceneSourceVersion(scene.version, executablePath),
        startedBy: "agent",
        timeout: limits.exportTimeout,
        mode: "inspect",
      }),
    );
    const job = yield* Deferred.await(entry.done);
    if (entry.inspection !== undefined) return entry.inspection;
    return yield* requestError(
      "unavailable",
      job.failure?.message ?? `The inspection ended ${job.status}.`,
    );
  });

  const runScript = Effect.fn("Blender.runScript")(
    function* (input: BlenderScriptInput) {
      const executablePath = yield* executableForJobs;
      const root = yield* threadRoot(input.threadId);
      const source = input.input === undefined ? null : yield* writableScene(root, input.input);
      const saveAs =
        input.saveAs === undefined ? undefined : yield* writableScene(root, input.saveAs);
      let code: { readonly text: string; readonly name: string };
      if ("inline" in input.code) {
        code = { text: input.code.inline, name: "<code>" };
      } else {
        const scriptFile = input.code.file;
        const script = yield* workspaceFile(root, scriptFile, ".py");
        if (script === null) return yield* requestError("file-not-found", scriptFile);
        const text = yield* fs
          .readFileString(script.file)
          .pipe(Effect.mapError(() => requestError("file-not-found", scriptFile)));
        code = { text, name: script.file };
      }
      // Each script saves over its own copy of the scene, so a second one would drop the first's edit.
      const saving = [...jobs.values()].find(
        (entry) =>
          entry.save !== undefined &&
          entry.save.target === saveAs?.file &&
          !isBlenderJobTerminal(entry.job),
      );
      if (saving?.save !== undefined) {
        return yield* requestError(
          "too-many-jobs",
          `job ${saving.job.id} is still saving ${saving.save.relative}; wait for it with blender_job, then retry.`,
        );
      }
      const sceneFile = saveAs?.file ?? source?.file;
      return yield* queueJob({
        threadId: input.threadId,
        root,
        // A script with no scene is named by its file; its previews reach no viewer.
        sceneFile: sceneFile ?? ("file" in input.code ? code.name : path.join(root, "<code>")),
        outputs: input.outputs,
        executablePath,
        sourceVersion: "",
        startedBy: "agent",
        timeout: timeoutFor(
          input.timeoutSeconds,
          input.outputs.includes("animation") ? limits.animationTimeout : limits.exportTimeout,
        ),
        mode: "script",
        script: {
          source: source?.exists === true ? source.file : undefined,
          code: code.text,
          codeName: code.name,
          saveAs: saveAs?.file,
        },
      });
    },
    (effect) => staging.withPermit(effect),
    Effect.map((entry) => entry.job),
  );

  const runScene = Effect.fn("Blender.runScene")(
    function* (
      input: BlenderSceneInput & {
        readonly outputs: ReadonlyArray<BlenderJobOutput>;
        readonly timeoutSeconds?: number | undefined;
      },
    ) {
      const executablePath = yield* executableForJobs;
      const scene = yield* sceneFile(input);
      return yield* queueJob({
        threadId: input.threadId,
        root: scene.root,
        sceneFile: scene.file,
        blendFile: scene.file,
        outputs: input.outputs,
        executablePath,
        sourceVersion: sceneSourceVersion(scene.version, executablePath),
        startedBy: "agent",
        timeout: timeoutFor(input.timeoutSeconds, outputTimeout(input.outputs)),
        mode: "scene",
      });
    },
    (effect) => staging.withPermit(effect),
    Effect.map((entry) => entry.job),
  );

  const jobDetail = Effect.fn("Blender.jobDetail")(function* (
    ref: BlenderJobRef,
    options?: { readonly wait?: boolean },
  ) {
    const entry = yield* findJob(ref);
    const job = options?.wait === true ? yield* Deferred.await(entry.done) : entry.job;
    const saved = job.status === "succeeded" ? entry.save?.relative : undefined;
    return {
      job,
      ...(entry.log === undefined ? {} : { log: entry.log }),
      ...(saved === undefined ? {} : { saved }),
    } satisfies BlenderJobDetail;
  });

  const streamThreadJobs = (threadId: ThreadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribed before the snapshot is read, so no change falls between the two.
        const subscription = yield* PubSub.subscribe(updates);
        const snapshot = [...jobs.values()]
          .filter((entry) => entry.job.threadId === threadId)
          .map((entry) => entry.job)
          .toSorted((a, b) => a.sequence - b.sequence);
        const first: BlenderJobEvent = { _tag: "Snapshot", jobs: snapshot };
        return Stream.make(first).pipe(
          Stream.concat(
            Stream.fromSubscription(subscription).pipe(
              Stream.filter((event) =>
                event._tag === "Updated"
                  ? event.job.threadId === threadId
                  : event.threadId === threadId,
              ),
            ),
          ),
        );
      }),
    );

  return Blender.of({
    status,
    readSceneFile,
    thumbnailFile,
    openScene,
    renderScene,
    cancelJob: Effect.fn("Blender.cancelJob")(function* (ref) {
      return yield* cancelEntry(yield* findJob(ref), "request");
    }),
    streamThreadJobs,
    inspect,
    runScript,
    runScene,
    jobDetail,
    hasOpenedScene: (threadId) => openedScenes.has(threadId),
    sceneOpens: Stream.fromPubSub(firstOpens),
    outputFile: Effect.fn("Blender.outputFile")(function* (ref) {
      const { job, dir } = yield* findJob(ref);
      if (ref.output === "preview") {
        const preview = job.result?.preview;
        if (
          preview === undefined ||
          (ref.revision !== undefined && ref.revision !== preview.revision)
        ) {
          return yield* requestError("job-not-found");
        }
        return path.join(dir, "out", previewFileName(preview.revision));
      }
      if (ref.output === "animation") {
        if (job.result?.animation === undefined) return yield* requestError("job-not-found");
        return path.join(dir, "out", ANIMATION_FILE);
      }
      if (job.result?.render === undefined) return yield* requestError("job-not-found");
      return path.join(dir, "out", RENDER_FILE);
    }),
  });
});

/** Wires jobs to a test's threads and folder. */
export const layerWith = (options: {
  readonly threads: BlenderThreads;
  readonly rootDir: string;
  readonly limits?: Partial<BlenderLimits>;
}) => Layer.effect(Blender, make({ ...options, limits: { ...DEFAULT_LIMITS, ...options.limits } }));

/** Server-lifetime: jobs outlive the connection that started them. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const engine = yield* Orchestrator.OrchestratorV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const threads: BlenderThreads = {
      workspaceRoot: (threadId) =>
        engine.getThreadRecords(threadId, []).pipe(
          Effect.flatMap(({ thread }) => {
            if (thread.deletedAt !== null || thread.archivedAt !== null) {
              return Effect.succeed(null);
            }
            if (thread.worktreePath !== null) return Effect.succeed(thread.worktreePath);
            return projects
              .get(thread.projectId)
              .pipe(
                Effect.map(
                  Option.match({ onNone: () => null, onSome: (project) => project.workspaceRoot }),
                ),
              );
          }),
          Effect.orElseSucceed(() => null),
        ),
      stops: engine.streamDomainEvents.pipe(
        Stream.map(threadStopFromEvent),
        Stream.filter((stop) => stop !== null),
        Stream.tapError((cause) => Effect.logWarning("Blender lost thread events", { cause })),
        Stream.retry(Schedule.spaced("1 second")),
        // The retry never gives up; this only closes the error channel.
        Stream.catchCause(() => Stream.empty),
      ),
    };
    return layerWith({ threads, rootDir: path.join(config.stateDir, "blender") });
  }),
);
