import {
  DESKTOP_BACKEND_IDLE_MARKER_FILE,
  DESKTOP_DETACHED_BACKEND_HANDOFF_FILE,
  DESKTOP_DETACHED_BACKEND_HANDOFF_TTL_MS,
  DESKTOP_PRIVILEGED_INSTALL_HANDOFF_TTL_MS,
  DESKTOP_QUIET_RELAUNCH_MARKER_FILE,
  DESKTOP_QUIET_RELAUNCH_TTL_MS,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const QuietRelaunchMarkerSchema = Schema.Struct({
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
  targetVersion: Schema.String,
});
export type QuietRelaunchMarker = typeof QuietRelaunchMarkerSchema.Type;

export const DetachedBackendHandoffSchema = Schema.Struct({
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
  pid: Schema.Int,
  port: Schema.Int,
  httpBaseUrl: Schema.String,
  serverVersion: Schema.String,
  protocolVersion: Schema.Int,
  targetVersion: Schema.String,
  desktopBootstrapSecret: Schema.optionalKey(Schema.String),
  desktopBootstrapToken: Schema.optionalKey(Schema.String),
});
export type DetachedBackendHandoff = typeof DetachedBackendHandoffSchema.Type;

export const BackendIdleMarkerSchema = Schema.Struct({
  pid: Schema.Int,
  idle: Schema.Boolean,
  updatedAt: Schema.Number,
});
export type BackendIdleMarker = typeof BackendIdleMarkerSchema.Type;

const QuietRelaunchMarkerJson = Schema.fromJsonString(QuietRelaunchMarkerSchema);
const DetachedBackendHandoffJson = Schema.fromJsonString(DetachedBackendHandoffSchema);
const BackendIdleMarkerJson = Schema.fromJsonString(BackendIdleMarkerSchema);

const encodeQuietRelaunch = Schema.encodeEffect(QuietRelaunchMarkerJson);
const decodeQuietRelaunch = Schema.decodeUnknownEffect(QuietRelaunchMarkerJson);
const encodeDetachedHandoff = Schema.encodeEffect(DetachedBackendHandoffJson);
const decodeDetachedHandoff = Schema.decodeUnknownEffect(DetachedBackendHandoffJson);
const decodeBackendIdleMarker = Schema.decodeUnknownEffect(BackendIdleMarkerJson);

export function isFreshWindowMarker(
  createdAt: number,
  expiresAt: number,
  nowMs: number,
  maxTtlMs: number,
): boolean {
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || !Number.isFinite(nowMs)) {
    return false;
  }
  if (createdAt > nowMs || expiresAt <= createdAt) {
    return false;
  }
  const cappedExpiry = Math.min(expiresAt, createdAt + maxTtlMs);
  return nowMs < cappedExpiry;
}

const writeAtomically = Effect.fn("desktop.updates.writeAtomically")(function* (
  filePath: string,
  contents: string,
  options?: { readonly mode?: number },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempPath = `${filePath}.tmp`;
  yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fs
    .writeFileString(tempPath, contents, options)
    .pipe(
      Effect.andThen(fs.rename(tempPath, filePath)),
      Effect.ensuring(fs.remove(tempPath, { force: true }).pipe(Effect.ignore)),
    );
});

const quietRelaunchMarkerPath = Effect.fn("desktop.updates.quietRelaunchMarkerPath")(function* (
  baseDir: string,
) {
  const path = yield* Path.Path;
  return path.join(baseDir, "runtime", DESKTOP_QUIET_RELAUNCH_MARKER_FILE);
});

const detachedBackendHandoffPath = Effect.fn("desktop.updates.detachedBackendHandoffPath")(
  function* (baseDir: string) {
    const path = yield* Path.Path;
    return path.join(baseDir, "runtime", DESKTOP_DETACHED_BACKEND_HANDOFF_FILE);
  },
);

const backendIdleMarkerPath = Effect.fn("desktop.updates.backendIdleMarkerPath")(function* (
  baseDir: string,
) {
  const path = yield* Path.Path;
  return path.join(baseDir, "runtime", DESKTOP_BACKEND_IDLE_MARKER_FILE);
});

export const readBackendIdleMarker = Effect.fn("desktop.updates.readBackendIdleMarker")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const filePath = yield* backendIdleMarkerPath(baseDir);
  return yield* fs
    .readFileString(filePath)
    .pipe(Effect.flatMap(decodeBackendIdleMarker), Effect.option);
});

export const removeBackendIdleMarker = Effect.fn("desktop.updates.removeBackendIdleMarker")(
  function* (baseDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* backendIdleMarkerPath(baseDir);
    yield* fs.remove(filePath, { force: true }).pipe(Effect.ignore);
  },
);

export const writeQuietRelaunchMarker = Effect.fn("desktop.updates.writeQuietRelaunchMarker")(
  function* (baseDir: string, targetVersion: string, ttlMs = DESKTOP_QUIET_RELAUNCH_TTL_MS) {
    const now = yield* Clock.currentTimeMillis;
    const filePath = yield* quietRelaunchMarkerPath(baseDir);
    const contents = yield* encodeQuietRelaunch({
      createdAt: now,
      expiresAt: now + ttlMs,
      targetVersion,
    });
    yield* writeAtomically(filePath, contents);
  },
);

export const removeQuietRelaunchMarker = Effect.fn("desktop.updates.removeQuietRelaunchMarker")(
  function* (baseDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* quietRelaunchMarkerPath(baseDir);
    yield* fs.remove(filePath, { force: true }).pipe(Effect.ignore);
  },
);

/** Consumes the quiet-relaunch marker once on boot and returns it only if still fresh. */
export const consumeQuietRelaunchMarker = Effect.fn("desktop.updates.consumeQuietRelaunchMarker")(
  function* (baseDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* quietRelaunchMarkerPath(baseDir);
    const raw = yield* fs.readFileString(filePath).pipe(Effect.option);
    if (Option.isNone(raw)) return Option.none<QuietRelaunchMarker>();
    yield* fs.remove(filePath, { force: true }).pipe(Effect.ignore);
    const parsed = yield* decodeQuietRelaunch(raw.value).pipe(Effect.option);
    if (Option.isNone(parsed)) return Option.none<QuietRelaunchMarker>();
    const now = yield* Clock.currentTimeMillis;
    return isFreshWindowMarker(
      parsed.value.createdAt,
      parsed.value.expiresAt,
      now,
      DESKTOP_PRIVILEGED_INSTALL_HANDOFF_TTL_MS,
    )
      ? parsed
      : Option.none<QuietRelaunchMarker>();
  },
);

export const writeDetachedBackendHandoff = Effect.fn("desktop.updates.writeDetachedBackendHandoff")(
  function* (
    baseDir: string,
    input: Omit<DetachedBackendHandoff, "createdAt" | "expiresAt">,
    ttlMs = DESKTOP_DETACHED_BACKEND_HANDOFF_TTL_MS,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const filePath = yield* detachedBackendHandoffPath(baseDir);
    const contents = yield* encodeDetachedHandoff({
      ...input,
      createdAt: now,
      expiresAt: now + ttlMs,
    });
    yield* writeAtomically(filePath, contents, { mode: 0o600 });
  },
);

export const removeDetachedBackendHandoff = Effect.fn(
  "desktop.updates.removeDetachedBackendHandoff",
)(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const filePath = yield* detachedBackendHandoffPath(baseDir);
  yield* fs.remove(filePath, { force: true }).pipe(Effect.ignore);
});

/** Consumes the Phase 2 detached-backend handoff record once on boot if still fresh. */
export const consumeDetachedBackendHandoff = Effect.fn(
  "desktop.updates.consumeDetachedBackendHandoff",
)(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const filePath = yield* detachedBackendHandoffPath(baseDir);
  const raw = yield* fs.readFileString(filePath).pipe(Effect.option);
  if (Option.isNone(raw)) return Option.none<DetachedBackendHandoff>();
  yield* fs.remove(filePath, { force: true }).pipe(Effect.ignore);
  const parsed = yield* decodeDetachedHandoff(raw.value).pipe(Effect.option);
  if (Option.isNone(parsed)) return Option.none<DetachedBackendHandoff>();
  const now = yield* Clock.currentTimeMillis;
  return isFreshWindowMarker(
    parsed.value.createdAt,
    parsed.value.expiresAt,
    now,
    DESKTOP_PRIVILEGED_INSTALL_HANDOFF_TTL_MS,
  )
    ? parsed
    : Option.none<DetachedBackendHandoff>();
});
