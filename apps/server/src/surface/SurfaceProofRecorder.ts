// oxlint-disable effecttsgo/node-builtin-import -- Uses Node fs for ffmpeg MP4 encoding in scoped temp dirs.
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type {
  PreviewAutomationRecordingCheckpoint,
  PreviewAutomationRecordingCheckpointStatus,
} from "@t3tools/contracts/previewAutomation";
import {
  SURFACE_MEDIA_ENVELOPE_HEADER_BYTES,
  SURFACE_MEDIA_RECORD_TYPE,
  SurfaceMediaConfig,
} from "@t3tools/contracts/surface";
import {
  RECORDING_PROOF_MAX_CHECKPOINTS,
  type RecordingProofCheckpoint,
  type RecordingProofReference,
  type RecordingProofSurface,
} from "@t3tools/shared/recordingProof";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import * as SurfaceMediaHub from "./SurfaceMediaHub.ts";

const TEXT_DECODER = new TextDecoder();
const decodeMediaConfig = Schema.decodeUnknownSync(Schema.fromJsonString(SurfaceMediaConfig));

const MAX_RECORDED_FRAMES = 3_600;
const MAX_RECORDING_TEMP_BYTES = 180 * 1024 * 1024;
const MAX_RECORDING_DURATION_MS = 10 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 250;

export class SurfaceProofRecordingError extends Schema.TaggedError<SurfaceProofRecordingError>()(
  "SurfaceProofRecordingError",
  {
    code: Schema.Literals([
      "not_active",
      "limit_reached",
      "no_frames",
      "too_large",
      "encode_failed",
    ]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface SurfaceProofStartResult {
  readonly startedAt: string;
}

export interface SurfaceProofCheckpointResult {
  readonly title: string;
  readonly status: PreviewAutomationRecordingCheckpointStatus;
  readonly offsetMs: number;
  readonly checkpointCount: number;
}

export interface SurfaceProofStopResult {
  readonly id: string;
  readonly path: string;
  readonly mimeType: "video/mp4";
  readonly sizeBytes: number;
  readonly createdAt: string;
  readonly title?: string;
  readonly durationMs: number;
  readonly width?: number;
  readonly height?: number;
  readonly checkpoints: ReadonlyArray<PreviewAutomationRecordingCheckpoint>;
  readonly recordingProof?: RecordingProofReference;
}

interface CapturedFrame {
  readonly file: string;
  readonly atMs: number;
}

interface ActiveSession {
  readonly key: string;
  /** Undefined for an outside MCP client's recording, which is kept as a pending upload. */
  readonly threadId: ThreadId | undefined;
  readonly surface: RecordingProofSurface;
  readonly startedAt: string;
  readonly elapsedMs: () => number;
  readonly tempDir: string;
  readonly ffmpeg: string;
  readonly captureLock: Semaphore.Semaphore;
  title?: string;
  width?: number;
  height?: number;
  readonly checkpoints: RecordingProofCheckpoint[];
  readonly frames: CapturedFrame[];
  totalTempBytes: number;
  lastFrameBytes: Uint8Array | null;
  frameSeq: number;
  stopped: boolean;
  durationMs: number | null;
  cleanupRan: boolean;
  fiber: Fiber.Fiber<void, never> | null;
  watchdogFiber: Fiber.Fiber<void, never> | null;
  readonly captureNow?: () => Effect.Effect<void>;
  readonly onStopCleanup?: () => Effect.Effect<void>;
}

function bytesEqual(a: Uint8Array | null, b: Uint8Array): boolean {
  if (a === null || a.byteLength !== b.byteLength) return false;
  return Buffer.compare(a, b) === 0;
}

function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (
    bytes.byteLength < 24 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47
  ) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

function detectImageExt(bytes: Uint8Array, mimeType?: string): "png" | "jpg" {
  if (mimeType?.includes("png")) return "png";
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "png";
  }
  return "jpg";
}

function ffmpegArgs(
  concatPath: string,
  outputPath: string,
  durationMs: number,
  targetDims?: { readonly width: number; readonly height: number },
) {
  const vf =
    targetDims && targetDims.width >= 2 && targetDims.height >= 2
      ? (() => {
          const w = Math.max(2, Math.floor(targetDims.width / 2) * 2);
          const h = Math.max(2, Math.floor(targetDims.height / 2) * 2);
          return `scale=${w}:${h}:force_original_aspect_ratio=decrease:eval=frame,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black:eval=frame,setsar=1,format=yuv420p`;
        })()
      : "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p";

  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    // A resize must not reset the fps filter and discard pictures it still holds.
    "-reinit_filter",
    "0",
    "-i",
    concatPath,
    // Resample sparse pictures by timestamp. Output -r can extend the last picture by seconds.
    "-vf",
    `${vf},fps=24`,
    "-t",
    String(durationMs / 1000),
    "-c:v",
    "libx264",
    "-preset",
    "fast",
    "-crf",
    "22",
    "-movflags",
    "+faststart",
    outputPath,
  ];
}

/**
 * Unified server-side proof recorder shared by Computer Use and Devices.
 * Subscribes directly to SurfaceMediaHub frames or polls a surface screenshot callback,
 * tracks timestamped checkpoints, and encodes a thread-owned MP4 attachment on stop.
 */
export class SurfaceProofRecorder extends Context.Service<
  SurfaceProofRecorder,
  {
    readonly hasActive: (key: string) => Effect.Effect<boolean>;
    readonly findKeyByPrefix: (prefix: string) => Effect.Effect<string | null>;
    readonly startMediaHub: (input: {
      readonly key: string;
      readonly threadId: ThreadId | undefined;
      readonly surface: RecordingProofSurface;
      readonly streamId: string;
      readonly title?: string;
      readonly allowFrame?: () => Effect.Effect<boolean>;
      /** Stops capturing, keeping the frames so far, when the stream ends, as a closed tab's does. */
      readonly endsWithStream?: boolean;
      readonly onStopCleanup?: () => Effect.Effect<void>;
    }) => Effect.Effect<SurfaceProofStartResult, SurfaceProofRecordingError>;
    readonly startPolling: (input: {
      readonly key: string;
      readonly threadId: ThreadId;
      readonly surface: RecordingProofSurface;
      readonly title?: string;
      readonly intervalMs?: number;
      readonly captureFrame: () => Effect.Effect<Uint8Array | null | "stop">;
      readonly onStopCleanup?: () => Effect.Effect<void>;
    }) => Effect.Effect<SurfaceProofStartResult, SurfaceProofRecordingError>;
    readonly checkpoint: (input: {
      readonly key: string;
      readonly title: string;
      readonly status?: PreviewAutomationRecordingCheckpointStatus;
      readonly detail?: string;
    }) => Effect.Effect<SurfaceProofCheckpointResult, SurfaceProofRecordingError>;
    readonly stop: (input: {
      readonly key: string;
      readonly title?: string;
      readonly showInChat?: boolean;
    }) => Effect.Effect<SurfaceProofStopResult, SurfaceProofRecordingError>;
    readonly abort: (key: string) => Effect.Effect<void>;
    readonly abortThread: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/surface/SurfaceProofRecorder") {}

const make = Effect.fn("SurfaceProofRecorder.make")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const mediaHub = yield* SurfaceMediaHub.SurfaceMediaHub;
  const scope = yield* Effect.scope;
  const sessions = new Map<string, ActiveSession>();
  const runner = yield* ProcessRunner.ProcessRunner;
  const starting = new Set<{
    key: string;
    threadId: ThreadId | undefined;
    cancelled: Deferred.Deferred<void>;
  }>();

  const checkEncoder = Effect.fn("SurfaceProofRecorder.checkEncoder")(function* (
    key: string,
    threadId: ThreadId | undefined,
    command: string,
  ) {
    // A turn can end while ffmpeg starts. Its late answer must never start watching again.
    const pending = { key, threadId, cancelled: yield* Deferred.make<void>() };
    starting.add(pending);
    const encoders = yield* runner
      .run({
        command,
        args: ["-hide_banner", "-encoders"],
        timeout: "10 seconds",
        maxOutputBytes: 128 * 1024,
      })
      .pipe(
        Effect.orElseSucceed(() => null),
        Effect.raceFirst(Deferred.await(pending.cancelled)),
        Effect.ensuring(Effect.sync(() => starting.delete(pending))),
      );
    if (yield* Deferred.isDone(pending.cancelled)) {
      return yield* new SurfaceProofRecordingError({
        code: "not_active",
        message: "The recording was cancelled before it started.",
      });
    }
    if (
      !encoders ||
      encoders.code !== 0 ||
      !/^\s*V\S*[ \t]+libx264(?:[ \t]|$)/m.test(`${encoders.stdout}\n${encoders.stderr}`)
    ) {
      return yield* new SurfaceProofRecordingError({
        code: "encode_failed",
        message:
          "Proof recording needs ffmpeg with the libx264 encoder on the T3 Code server. Install it on PATH or set SERVE_EMU_FFMPEG there and restart the server.",
      });
    }
  });

  const runStopCleanupOnce = Effect.fn("SurfaceProofRecorder.runStopCleanupOnce")(function* (
    session: ActiveSession,
  ) {
    if (session.cleanupRan) return;
    session.cleanupRan = true;
    if (session.onStopCleanup) {
      yield* session.onStopCleanup().pipe(Effect.ignore);
    }
  });

  const haltCapture = Effect.fn("SurfaceProofRecorder.haltCapture")(function* (
    session: ActiveSession,
  ) {
    session.durationMs ??= session.elapsedMs();
    if (session.fiber !== null) {
      const fiber = session.fiber;
      session.fiber = null;
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
    }
    yield* runStopCleanupOnce(session);
  });

  const recordFrame = Effect.fn("SurfaceProofRecorder.recordFrame")(function* (
    session: ActiveSession,
    bytes: Uint8Array,
    dims?: { width?: number; height?: number; mimeType?: string },
  ) {
    if (
      session.stopped ||
      session.durationMs !== null ||
      bytes.byteLength === 0 ||
      session.frames.length >= MAX_RECORDED_FRAMES ||
      session.totalTempBytes + bytes.byteLength > MAX_RECORDING_TEMP_BYTES ||
      bytesEqual(session.lastFrameBytes, bytes)
    ) {
      return;
    }
    const ext = detectImageExt(bytes, dims?.mimeType);
    const pngDims = ext === "png" ? readPngDimensions(bytes) : undefined;
    const width = dims?.width ?? pngDims?.width;
    const height = dims?.height ?? pngDims?.height;
    if (width && width > 0 && height && height > 0) {
      session.width = width;
      session.height = height;
    }
    const seq = session.frameSeq++;
    const file = NodePath.join(session.tempDir, `f_${String(seq).padStart(5, "0")}.${ext}`);
    const atMs = session.elapsedMs();
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const wrote = yield* Effect.tryPromise({
          try: () => NodeFSP.writeFile(file, bytes),
          catch: () => null,
        }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (!wrote || session.stopped) return;
        session.lastFrameBytes = bytes;
        session.totalTempBytes += bytes.byteLength;
        session.frames.push({ file, atMs });
      }),
    );
  });

  const cleanupSession = Effect.fn("SurfaceProofRecorder.cleanupSession")(function* (
    session: ActiveSession,
  ) {
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        session.stopped = true;
        session.durationMs ??= session.elapsedMs();
        if (session.watchdogFiber !== null) {
          const watchdog = session.watchdogFiber;
          session.watchdogFiber = null;
          yield* Fiber.interrupt(watchdog).pipe(Effect.ignore);
        }
        yield* haltCapture(session);
        yield* Effect.tryPromise({
          try: () => NodeFSP.rm(session.tempDir, { recursive: true, force: true }),
          catch: () => null,
        }).pipe(Effect.ignore);
      }),
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.forEach([...sessions.values()], (session) => cleanupSession(session), {
      discard: true,
    }).pipe(Effect.tap(() => Effect.sync(() => sessions.clear()))),
  );

  // Claims the map slot synchronously so concurrent starts for the same key cannot orphan a session.
  const createSession = Effect.fn("SurfaceProofRecorder.createSession")(function* (input: {
    readonly key: string;
    readonly threadId: ThreadId | undefined;
    readonly surface: RecordingProofSurface;
    readonly title?: string;
    readonly captureNow?: () => Effect.Effect<void>;
    readonly onStopCleanup?: () => Effect.Effect<void>;
  }) {
    const ffmpeg = (yield* HostProcess.Environment).SERVE_EMU_FFMPEG?.trim() || "ffmpeg";
    if (!sessions.has(input.key)) yield* checkEncoder(input.key, input.threadId, ffmpeg);
    const startedAt = DateTime.formatIso(yield* DateTime.now);
    const clock = yield* Clock.Clock;
    const start = clock.monotonicTimeNanosUnsafe();
    const created = yield* Effect.try({
      try: () => {
        const existing = sessions.get(input.key);
        if (existing) {
          if (input.title) existing.title = input.title;
          return { session: existing, reused: true as const };
        }
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-proof-rec-"));
        const session: ActiveSession = {
          key: input.key,
          threadId: input.threadId,
          surface: input.surface,
          startedAt,
          ffmpeg,
          elapsedMs: () =>
            Math.min(
              MAX_RECORDING_DURATION_MS,
              Math.round(Number(clock.monotonicTimeNanosUnsafe() - start) / 1_000_000),
            ),
          tempDir,
          captureLock: Semaphore.makeUnsafe(1),
          ...(input.title ? { title: input.title } : {}),
          checkpoints: [],
          frames: [],
          totalTempBytes: 0,
          lastFrameBytes: null,
          frameSeq: 0,
          stopped: false,
          durationMs: null,
          cleanupRan: false,
          fiber: null,
          watchdogFiber: null,
          ...(input.captureNow ? { captureNow: input.captureNow } : {}),
          ...(input.onStopCleanup ? { onStopCleanup: input.onStopCleanup } : {}),
        };
        sessions.set(input.key, session);
        return { session, reused: false as const };
      },
      catch: (cause) =>
        new SurfaceProofRecordingError({
          code: "encode_failed",
          message: `Could not create recording temp directory: ${String(cause)}`,
        }),
    });
    if (created.reused) {
      return created;
    }
    const { session } = created;
    // Halt live capture and release viewers at the cap while retaining captured frames until stop/turn-end.
    session.watchdogFiber = yield* Effect.sleep(Duration.millis(MAX_RECORDING_DURATION_MS)).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          session.watchdogFiber = null;
          if (session.stopped) return Effect.void;
          return haltCapture(session);
        }),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    return created;
  });

  const startMediaHub: SurfaceProofRecorder["Service"]["startMediaHub"] = Effect.fn(
    "SurfaceProofRecorder.startMediaHub",
  )(function* (input) {
    const { session, reused } = yield* createSession({
      key: input.key,
      threadId: input.threadId,
      surface: input.surface,
      ...(input.title ? { title: input.title } : {}),
      ...(input.onStopCleanup ? { onStopCleanup: input.onStopCleanup } : {}),
    });
    if (reused) {
      return { startedAt: session.startedAt };
    }
    let lastDims: { width?: number; height?: number; mimeType?: string } = {};
    const isEnd = (record: Uint8Array) =>
      input.endsWithStream === true &&
      record.byteLength >= SURFACE_MEDIA_ENVELOPE_HEADER_BYTES &&
      record[4] === SURFACE_MEDIA_RECORD_TYPE.end;
    const fiber = yield* mediaHub.subscribe(input.streamId).pipe(
      Stream.takeUntil(isEnd),
      Stream.runForEach((record) =>
        Effect.gen(function* () {
          if (session.stopped || session.durationMs !== null) return;
          if (isEnd(record)) {
            session.durationMs = session.elapsedMs();
            return;
          }
          if (record.byteLength <= SURFACE_MEDIA_ENVELOPE_HEADER_BYTES) return;
          const recordType = record[4];
          const payload = record.subarray(SURFACE_MEDIA_ENVELOPE_HEADER_BYTES);
          if (recordType === SURFACE_MEDIA_RECORD_TYPE.config) {
            const parsedOption = yield* Effect.try({
              try: () => decodeMediaConfig(TEXT_DECODER.decode(payload)),
              catch: () => null,
            }).pipe(Effect.option);
            if (Option.isSome(parsedOption)) {
              const parsed = parsedOption.value;
              lastDims = {
                width: parsed.width,
                height: parsed.height,
                ...(parsed.mimeType ? { mimeType: parsed.mimeType } : {}),
              };
            }
            return;
          }
          if (recordType === SURFACE_MEDIA_RECORD_TYPE.image) {
            if (input.allowFrame) {
              const allowed = yield* input.allowFrame().pipe(Effect.orElseSucceed(() => false));
              if (!allowed) return;
            }
            yield* recordFrame(session, payload, lastDims);
          }
        }),
      ),
      Effect.ignore,
      Effect.forkIn(scope, { startImmediately: true }),
    );
    if (session.stopped || session.durationMs !== null || sessions.get(input.key) !== session) {
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
      return { startedAt: session.startedAt };
    }
    session.fiber = fiber;
    return { startedAt: session.startedAt };
  });

  const startPolling: SurfaceProofRecorder["Service"]["startPolling"] = Effect.fn(
    "SurfaceProofRecorder.startPolling",
  )(function* (input) {
    let createdSession: ActiveSession | null = null;
    const captureOnce = (session: ActiveSession) =>
      session.captureLock.withPermits(1)(
        Effect.gen(function* () {
          if (session.stopped || session.durationMs !== null) return;
          const result = yield* input.captureFrame().pipe(Effect.orElseSucceed(() => null));
          if (result === "stop") {
            session.durationMs ??= session.elapsedMs();
            return;
          }
          if (result !== null) {
            yield* recordFrame(session, result);
          }
        }),
      );
    const { session, reused } = yield* createSession({
      key: input.key,
      threadId: input.threadId,
      surface: input.surface,
      ...(input.title ? { title: input.title } : {}),
      captureNow: () => (createdSession ? captureOnce(createdSession) : Effect.void),
      ...(input.onStopCleanup ? { onStopCleanup: input.onStopCleanup } : {}),
    });
    createdSession = session;
    if (reused) {
      return { startedAt: session.startedAt };
    }
    // Seed an initial frame synchronously before returning so even a brief recording has frames.
    yield* captureOnce(session);
    if (session.stopped || session.durationMs !== null || sessions.get(input.key) !== session) {
      return { startedAt: session.startedAt };
    }
    const interval = Duration.millis(Math.max(100, input.intervalMs ?? DEFAULT_POLL_INTERVAL_MS));
    const fiber = yield* Effect.whileLoop({
      while: () =>
        !session.stopped && session.durationMs === null && sessions.get(input.key) === session,
      body: () => Effect.sleep(interval).pipe(Effect.andThen(captureOnce(session))),
      step: () => undefined,
    }).pipe(Effect.ignore, Effect.forkIn(scope));
    if (session.stopped || session.durationMs !== null || sessions.get(input.key) !== session) {
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
      return { startedAt: session.startedAt };
    }
    session.fiber = fiber;
    return { startedAt: session.startedAt };
  });

  const checkpoint: SurfaceProofRecorder["Service"]["checkpoint"] = Effect.fn(
    "SurfaceProofRecorder.checkpoint",
  )(function* (input) {
    const session = sessions.get(input.key);
    if (!session) {
      return yield* new SurfaceProofRecordingError({
        code: "not_active",
        message: "No recording is active for this surface.",
      });
    }
    if (session.checkpoints.length >= RECORDING_PROOF_MAX_CHECKPOINTS) {
      return yield* new SurfaceProofRecordingError({
        code: "limit_reached",
        message: `A recording supports at most ${RECORDING_PROOF_MAX_CHECKPOINTS} checkpoints.`,
      });
    }
    if (session.captureNow && session.durationMs === null) {
      yield* session.captureNow().pipe(Effect.ignore);
    }
    if (session.durationMs !== null || sessions.get(input.key) !== session) {
      return yield* new SurfaceProofRecordingError({
        code: "not_active",
        message: "Capture has ended. Stop the recording to save the video so far.",
      });
    }
    const offsetMs = session.elapsedMs();
    const status = input.status ?? "passed";
    const entry: RecordingProofCheckpoint = {
      title: input.title,
      status,
      offsetMs,
      ...(input.detail ? { detail: input.detail } : {}),
    };
    session.checkpoints.push(entry);
    return {
      title: entry.title,
      status: entry.status,
      offsetMs: entry.offsetMs,
      checkpointCount: session.checkpoints.length,
    };
  });

  const cancelStarts = (
    matches: (pending: { key: string; threadId: ThreadId | undefined }) => boolean,
  ) => {
    for (const pending of starting) {
      if (matches(pending)) Deferred.doneUnsafe(pending.cancelled, Effect.void);
    }
  };

  const stop: SurfaceProofRecorder["Service"]["stop"] = Effect.fn("SurfaceProofRecorder.stop")(
    function* (input) {
      cancelStarts((pending) => pending.key === input.key);
      const session = sessions.get(input.key);
      if (!session) {
        return yield* new SurfaceProofRecordingError({
          code: "not_active",
          message: "No recording is active for this surface.",
        });
      }
      sessions.delete(input.key);
      let writtenPath: string | undefined;

      return yield* Effect.gen(function* () {
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (session.watchdogFiber !== null) {
              const watchdog = session.watchdogFiber;
              session.watchdogFiber = null;
              yield* Fiber.interrupt(watchdog).pipe(Effect.ignore);
            }
            if (session.fiber !== null) {
              const fiber = session.fiber;
              session.fiber = null;
              yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
            }
          }),
        );
        if (session.captureNow && session.durationMs === null) {
          yield* session.captureNow().pipe(Effect.ignore);
        }
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            session.stopped = true;
            session.durationMs ??= session.elapsedMs();
            yield* runStopCleanupOnce(session);
          }),
        );

        const lastFrame = session.frames.at(-1);
        if (!lastFrame) {
          return yield* new SurfaceProofRecordingError({
            code: "no_frames",
            message:
              session.surface === "computer"
                ? "The recording captured no frames. It records only the computer this thread runs on. Apps on a linked machine can't be recorded; show a computer_snapshot instead."
                : "The recording captured no frames.",
          });
        }

        // Include the final picture's reading time in the duration shown on the proof card.
        const totalDurationMs = Math.min(
          MAX_RECORDING_DURATION_MS,
          Math.max(500, session.durationMs ?? session.elapsedMs(), lastFrame.atMs + 400),
        );
        const concatLines: string[] = [];
        for (let i = 0; i < session.frames.length; i += 1) {
          const cur = session.frames[i]!;
          const next = session.frames[i + 1];
          // The first picture fills the wait for it. Later pictures stay at their checkpoint times.
          const durMs = (next?.atMs ?? totalDurationMs) - (i === 0 ? 0 : cur.atMs);
          if (durMs <= 0) continue;
          concatLines.push(`file '${cur.file.replaceAll("'", "'\\''")}'`);
          concatLines.push(`duration ${(durMs / 1000).toFixed(4)}`);
        }
        concatLines.push(`file '${lastFrame.file.replaceAll("'", "'\\''")}'`);

        const concatPath = NodePath.join(session.tempDir, "frames.txt");
        yield* Effect.tryPromise({
          try: () => NodeFSP.writeFile(concatPath, concatLines.join("\n") + "\n", "utf8"),
          catch: (cause) =>
            new SurfaceProofRecordingError({
              code: "encode_failed",
              message: `Could not prepare recording frames: ${String(cause)}`,
            }),
        });

        const threadSegment =
          session.threadId === undefined
            ? PENDING_ATTACHMENT_THREAD_SEGMENT
            : toSafeThreadAttachmentSegment(session.threadId);
        if (!threadSegment) {
          return yield* new SurfaceProofRecordingError({
            code: "encode_failed",
            message: "Could not resolve thread attachment storage path.",
          });
        }
        const attachmentId = `${threadSegment}-${NodeCrypto.randomUUID()}-mp4`;
        const finalPath = resolveAttachmentRelativePath({
          attachmentsDir: config.attachmentsDir,
          relativePath: `${attachmentId}.mp4`,
        });
        if (!finalPath) {
          return yield* new SurfaceProofRecordingError({
            code: "encode_failed",
            message: "Could not resolve attachment destination path.",
          });
        }

        const targetDims =
          session.width && session.height
            ? { width: session.width, height: session.height }
            : undefined;
        yield* Effect.tryPromise({
          try: () => NodeFSP.mkdir(config.attachmentsDir, { recursive: true }),
          catch: (cause) =>
            new SurfaceProofRecordingError({
              code: "encode_failed",
              message: `Could not create attachment directory: ${String(cause)}`,
            }),
        });
        writtenPath = finalPath;
        const result = yield* runner
          .run({
            command: session.ffmpeg,
            args: ffmpegArgs(concatPath, finalPath, totalDurationMs, targetDims),
            timeout: "90 seconds",
            maxOutputBytes: 4096,
            outputMode: "truncate",
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new SurfaceProofRecordingError({
                  code: "encode_failed",
                  message:
                    cause._tag === "ProcessTimeoutError"
                      ? "ffmpeg encoding timed out."
                      : "Could not run ffmpeg to encode the proof video.",
                  cause,
                }),
            ),
          );
        if (result.code !== 0) {
          return yield* new SurfaceProofRecordingError({
            code: "encode_failed",
            message: /no space left on device/i.test(result.stderr)
              ? "The T3 Code server ran out of disk space while saving the proof video."
              : `Could not encode proof video (ffmpeg exited with code ${result.code}).`,
            cause: result.stderr.trim(),
          });
        }

        const stat = yield* Effect.tryPromise({
          try: () => NodeFSP.stat(finalPath),
          catch: (cause) =>
            new SurfaceProofRecordingError({
              code: "encode_failed",
              message: `Encoded recording could not be read: ${String(cause)}`,
            }),
        });
        const sizeBytes = Number(stat.size);
        if (sizeBytes <= 0 || sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
          return yield* new SurfaceProofRecordingError({
            code: sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES ? "too_large" : "no_frames",
            message:
              sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES
                ? "The recording exceeded the 50 MiB attachment limit."
                : "The encoded recording was empty.",
          });
        }

        const resolvedTitle = input.title ?? session.title;
        const checkpoints = [...session.checkpoints];
        const shouldShowInChat =
          input.showInChat !== false &&
          (input.showInChat === true || resolvedTitle !== undefined || checkpoints.length > 0);
        const recordingProof: RecordingProofReference | undefined = shouldShowInChat
          ? {
              attachmentId,
              mimeType: "video/mp4",
              surface: session.surface,
              ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
              sizeBytes,
              durationMs: totalDurationMs,
              ...(session.width !== undefined ? { width: session.width } : {}),
              ...(session.height !== undefined ? { height: session.height } : {}),
              checkpoints,
            }
          : undefined;
        const createdAt = DateTime.formatIso(yield* DateTime.now);

        return {
          id: attachmentId,
          path: finalPath,
          mimeType: "video/mp4" as const,
          sizeBytes,
          createdAt,
          ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
          durationMs: totalDurationMs,
          ...(session.width !== undefined ? { width: session.width } : {}),
          ...(session.height !== undefined ? { height: session.height } : {}),
          checkpoints,
          ...(recordingProof ? { recordingProof } : {}),
        };
      }).pipe(
        // ffmpeg writes in place, so a failed or cancelled encode leaves part of a video.
        Effect.onError(() =>
          writtenPath === undefined
            ? Effect.void
            : Effect.ignore(
                Effect.tryPromise({
                  try: () => NodeFSP.rm(writtenPath!, { force: true, maxRetries: 3 }),
                  catch: () => null,
                }),
              ),
        ),
        Effect.ensuring(cleanupSession(session)),
      );
    },
  );

  const abort: SurfaceProofRecorder["Service"]["abort"] = Effect.fn("SurfaceProofRecorder.abort")(
    function* (key) {
      cancelStarts((pending) => pending.key === key);
      const session = sessions.get(key);
      if (!session) return;
      sessions.delete(key);
      yield* cleanupSession(session);
    },
  );

  const abortThread: SurfaceProofRecorder["Service"]["abortThread"] = Effect.fn(
    "SurfaceProofRecorder.abortThread",
  )(function* (threadId) {
    cancelStarts((pending) => pending.threadId === threadId);
    const matching: ActiveSession[] = [];
    for (const [key, session] of sessions.entries()) {
      if (session.threadId === threadId) {
        sessions.delete(key);
        matching.push(session);
      }
    }
    if (matching.length === 0) return;
    yield* Effect.forEach(matching, (session) => cleanupSession(session), { discard: true });
  });

  return {
    hasActive: (key) => Effect.sync(() => sessions.has(key)),
    findKeyByPrefix: (prefix) =>
      Effect.sync(() => {
        for (const key of sessions.keys()) {
          if (key.startsWith(prefix)) return key;
        }
        return null;
      }),
    startMediaHub,
    startPolling,
    checkpoint,
    stop,
    abort,
    abortThread,
  } satisfies SurfaceProofRecorder["Service"];
});

export const layer = Layer.effect(SurfaceProofRecorder, make()).pipe(
  Layer.provide(ProcessRunner.layer),
);

/** Aborts any forgotten surface proof recording when its owning thread ends a turn or is closed. */
export const layerThreadReactor = Layer.effectDiscard(
  Effect.gen(function* () {
    const recorder = yield* SurfaceProofRecorder;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        if (
          event.type === "thread.deleted" ||
          event.type === "thread.archived" ||
          (event.type === "run.updated" && event.payload.completedAt !== null)
        ) {
          return recorder.abortThread(event.threadId);
        }
        return Effect.void;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("surface proof recorder thread reactor stopped", { cause }),
        ),
      ),
    );
  }),
);
