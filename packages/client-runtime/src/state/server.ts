import { migrateConnectedHost } from "./linuxMigration.ts";
import {
  errorI18nMessage,
  type MarkedText,
  markedTextEnglish,
  resolveMarkedText,
  thrownErrorMessage,
  withI18nMessage,
} from "../errors/translatable.ts";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { DesktopUpdateChannel } from "@t3tools/contracts/ipc";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  type ServerConfig,
  type ServerFeatureFlags,
  type ServerLifecycleStreamReadyEvent,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateResult,
  ServerSelfUpdateError,
} from "@t3tools/contracts/server";
import {
  type ServerSettings,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  resolveProviderInstanceEnabled,
  canReclaimDatabase,
  shouldRecommendDatabaseCompaction,
} from "@t3tools/contracts/settings";
import {
  USAGE_CONTRACT_VERSION,
  UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import {
  applyWorkflowRunsUpdate,
  type WorkflowRunsAboutInput,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts/workflow";
import { WrappedHistory, WrappedReadError } from "@t3tools/contracts/wrapped";
import {
  KEYBINDINGS_DEFAULTS_DIGEST,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
  createRuntimeCommand,
  isEnvironmentRpcUnavailable,
} from "./runtime.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import { groupUpdates, publishWaitingUpdates } from "./groupedUpdates.ts";
import { persistQuery, type QueryPersistence } from "./queryPersistence.ts";
import { sameData } from "./sameData.ts";
import { readWrappedThreadHistory } from "./wrappedThreadHistory.ts";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  type WorkflowRunNode,
  workflowRunRefreshKey,
} from "../workflows.ts";
import {
  currentSession,
  isRpcClientError,
  request,
  requestGuarded,
  requestInSession,
  runStream,
  runStreamInSession,
  subscribe,
  subscribeDynamicWithSession,
  type EnvironmentRpcInput,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { mSource, msg, select, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { bumpMcpGatewayRevision, mcpGatewayRevision } from "./mcpGatewayRevision.ts";

import * as EnvironmentServers from "./environmentServers.ts";
import {
  EMPTY_SERVER_LIFECYCLE_STATE,
  type EnvironmentServerLifecycleState,
  type FetchedWorkspaceSnapshot,
  makeServerConfigValueResolver,
  resolveServerWelcomeState,
} from "./environmentServers.ts";

export type { ServerConfigProjection } from "./serverConfigProjection.ts";
export {
  type EnvironmentServerWelcomeState,
  type FetchedMachineCatalog,
  type ServerConfigSubscriptionOptions,
} from "./environmentServers.ts";
export * as EnvironmentServers from "./environmentServers.ts";

function mapLifecycleResult<A, E>(
  result: AsyncResult.AsyncResult<EnvironmentServerLifecycleState, E>,
  select: (state: EnvironmentServerLifecycleState) => A | null,
): AsyncResult.AsyncResult<A, E> {
  return AsyncResult.flatMap(result, (state): AsyncResult.AsyncResult<A, E> => {
    const value = select(state);
    if (value === null) return AsyncResult.initial(result.waiting);
    return result._tag === "Success"
      ? AsyncResult.success(value, result)
      : AsyncResult.success(value, { waiting: result.waiting });
  });
}

/** Whether an environment's server turned on a feature flag; unset flags and unloaded configs are off. */
export function hasFeatureFlag(
  config: Pick<ServerConfig, "featureFlags"> | null | undefined,
  flag: keyof ServerFeatureFlags,
): boolean {
  return config?.featureFlags?.[flag] === true;
}

export function diagnosticsHistorySinceTimestamp(
  previous: Option.Option<{
    readonly windowMs: number;
    readonly bucketMs: number;
    readonly retainedSampleCount: number;
    readonly buckets: ReadonlyArray<{ readonly startedAt: DateTime.Utc }>;
  }>,
  input: { readonly sinceTimestamp?: number | undefined },
): number | undefined {
  if (input.sinceTimestamp !== undefined || Option.isNone(previous)) {
    return undefined;
  }
  const prev = previous.value;
  // A failed native read returns zero-filled buckets with no samples. Request full history next
  // so recovered samples backfill those buckets instead of only the incremental tail.
  if (
    !(prev.retainedSampleCount > 0) ||
    !Array.isArray(prev.buckets) ||
    prev.buckets.length === 0 ||
    typeof prev.windowMs !== "number" ||
    typeof prev.bucketMs !== "number"
  ) {
    return undefined;
  }
  const lastBucket = prev.buckets[prev.buckets.length - 1];
  if (lastBucket === undefined || !DateTime.isDateTime(lastBucket.startedAt)) {
    return undefined;
  }
  const ms = DateTime.toEpochMillis(lastBucket.startedAt);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
}

function alignedDiagnosticsBucketStart(ms: number, bucketMs: number): number {
  return Math.floor(ms / bucketMs) * bucketMs;
}

export function mergeIncrementalDiagnosticsBuckets<
  Bucket extends { readonly startedAt: DateTime.Utc; readonly endedAt: DateTime.Utc },
>(
  previous: Option.Option<{
    readonly windowMs: number;
    readonly bucketMs: number;
    readonly buckets: ReadonlyArray<Bucket>;
  }>,
  incoming: {
    readonly readAt: DateTime.Utc;
    readonly windowMs: number;
    readonly bucketMs: number;
    readonly buckets: ReadonlyArray<Bucket>;
    readonly incremental?: boolean | undefined;
  },
): ReadonlyArray<Bucket> | null {
  if (
    incoming.incremental !== true ||
    Option.isNone(previous) ||
    !Array.isArray(previous.value.buckets) ||
    !Array.isArray(incoming.buckets) ||
    !DateTime.isDateTime(incoming.readAt) ||
    typeof incoming.windowMs !== "number" ||
    typeof incoming.bucketMs !== "number" ||
    incoming.bucketMs <= 0
  ) {
    return null;
  }
  const prev = previous.value;
  if (prev.windowMs !== incoming.windowMs || prev.bucketMs !== incoming.bucketMs) {
    return null;
  }
  const readAtMs = DateTime.toEpochMillis(incoming.readAt);
  const windowStartMs = readAtMs - incoming.windowMs;
  const bucketMs = incoming.bucketMs;

  const mergedBySlot = new Map<number, Bucket>();
  for (const bucket of incoming.buckets) {
    if (!DateTime.isDateTime(bucket.startedAt) || !DateTime.isDateTime(bucket.endedAt)) {
      return null;
    }
    const startMs = DateTime.toEpochMillis(bucket.startedAt);
    const endMs = DateTime.toEpochMillis(bucket.endedAt);
    if (startMs < windowStartMs || endMs <= startMs || endMs > readAtMs) {
      return null;
    }
    mergedBySlot.set(alignedDiagnosticsBucketStart(startMs, bucketMs), bucket);
  }

  // Only retain prior buckets fully inside [windowStartMs, readAtMs]; any bucket starting before
  // windowStartMs holds expired samples and must come recomputed from `incoming` (or a full read).
  for (const bucket of prev.buckets) {
    if (!DateTime.isDateTime(bucket.startedAt) || !DateTime.isDateTime(bucket.endedAt)) {
      continue;
    }
    const startMs = DateTime.toEpochMillis(bucket.startedAt);
    const endMs = DateTime.toEpochMillis(bucket.endedAt);
    if (startMs < windowStartMs || endMs <= startMs || endMs > readAtMs) {
      continue;
    }
    const slot = alignedDiagnosticsBucketStart(startMs, bucketMs);
    if (!mergedBySlot.has(slot)) {
      mergedBySlot.set(slot, bucket);
    }
  }

  const merged = [...mergedBySlot.values()].sort(
    (left, right) =>
      DateTime.toEpochMillis(left.startedAt) - DateTime.toEpochMillis(right.startedAt),
  );
  if (merged.length === 0) {
    return null;
  }
  if (
    DateTime.toEpochMillis(merged[0]!.startedAt) !== windowStartMs ||
    DateTime.toEpochMillis(merged[merged.length - 1]!.endedAt) !== readAtMs
  ) {
    return null;
  }
  for (let index = 1; index < merged.length; index += 1) {
    if (
      DateTime.toEpochMillis(merged[index - 1]!.endedAt) !==
      DateTime.toEpochMillis(merged[index]!.startedAt)
    ) {
      return null;
    }
  }
  return merged;
}

/** A server older than Wrapped rejects the method with this defect (effect RpcServer). */
export function isUnknownRequestTag(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some((reason) => {
    if (!Cause.isDieReason(reason)) return false;
    const defect = reason.defect;
    const message =
      typeof defect === "object" && defect !== null && "message" in defect
        ? defect.message
        : defect;
    return typeof message === "string" && message.startsWith("Unknown request tag");
  });
}

export function hydrateUsageSummary(reply: UsageSummary, base: UsageSummary | null): UsageSummary {
  if (
    reply.notModified !== true ||
    base === null ||
    reply.revision === undefined ||
    base.revision !== reply.revision
  ) {
    return reply;
  }
  const hydrated = { ...reply, buckets: base.buckets };
  delete hydrated.notModified;
  return hydrated;
}

export type ServerUpdateStage = "downloading" | "installing" | "resuming";

export type ServerUpdateState =
  | { readonly status: "idle" }
  | {
      readonly status: "running";
      readonly stage: ServerUpdateStage;
      readonly fromVersion: string;
      readonly targetVersion: string;
      /** The service launcher's id for an accepted update, used to find its outcome later. */
      readonly updateId?: string;
    }
  | {
      readonly status: "failed";
      readonly stage: ServerUpdateStage;
      readonly fromVersion: string;
      readonly targetVersion: string;
      readonly message: string;
      /** `message` as marked text, so it follows the UI language; absent for plain error text. */
      readonly i18nMessage?: MarkedText;
    };

export interface ServerUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly input: EnvironmentRpcInput<typeof WS_METHODS.serverUpdateServer>;
}

const IDLE_SERVER_UPDATE_STATE: ServerUpdateState = { status: "idle" };
const EMPTY_SERVER_UPDATE_STATE_ATOM = Atom.make<ServerUpdateState>(IDLE_SERVER_UPDATE_STATE).pipe(
  Atom.withLabel("environment-data:server:update-state:empty"),
);
/** A run about an item, with the environment that ran it. */
export interface WorkflowRunAboutRow {
  readonly environmentId: EnvironmentId;
  readonly node: WorkflowRunNode;
}

export const serverUpdateStateAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<ServerUpdateState>(IDLE_SERVER_UPDATE_STATE).pipe(
    // An update keeps running after the screen showing it closes.
    Atom.keepAlive,
    Atom.withLabel(`environment-data:server:update-state:${environmentId}`),
  ),
);

export class ServerUpdateResumeTimeoutError extends Schema.TaggedError<ServerUpdateResumeTimeoutError>()(
  "ServerUpdateResumeTimeoutError",
  {
    environmentId: Schema.String,
    targetVersion: Schema.String,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Could not confirm that the server resumed on t3@${{ version: this.targetVersion }}. Reconnect to check the update outcome.`,
    ];
  }
}

export class ServerUpdateProgressIncompleteError extends Schema.TaggedError<ServerUpdateProgressIncompleteError>()(
  "ServerUpdateProgressIncompleteError",
  {
    targetVersion: Schema.String,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`The t3@${{ version: this.targetVersion }} update ended before the server accepted the restart.`,
    ];
  }
}

const DESKTOP_RESUMED_WITHOUT_UPDATE = msg(
  "The desktop app resumed without installing the prepared update.",
);

export class ServerUpdateTerminalError extends Schema.TaggedError<ServerUpdateTerminalError>()(
  "ServerUpdateTerminalError",
  {
    targetVersion: Schema.String,
    status: Schema.Literals(["committed", "rolled-back", "failed"]),
    reason: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.reason ?? markedTextEnglish(this.statusText);
  }

  get i18nMessage(): MarkedText | undefined {
    return this.reason === undefined
      ? this.statusText
      : this.reason === DESKTOP_RESUMED_WITHOUT_UPDATE
        ? [DESKTOP_RESUMED_WITHOUT_UPDATE]
        : undefined;
  }

  private get statusText(): MarkedText {
    const version = this.targetVersion;
    switch (this.status) {
      case "committed":
        return [msg`The t3@${{ version }} update committed.`];
      case "rolled-back":
        return [msg`The t3@${{ version }} update rolled-back.`];
      case "failed":
        return [msg`The t3@${{ version }} update failed.`];
    }
  }
}

// Covers the service launcher's 30-minute trial deadline (PREPARED_TIMEOUT_MS)
// and a final restart of the previous version when the trial rolls back.
const SERVER_UPDATE_RESUME_TIMEOUT = Duration.minutes(32);
// A live host replays its ready on subscribe within a round trip; past this, update without a baseline.
const SERVER_UPDATE_ACCEPTING_READY_TIMEOUT = Duration.seconds(5);

export function matchesServerUpdateReadyEvent(
  result: ServerSelfUpdateResult,
  event: ServerLifecycleStreamReadyEvent,
): boolean {
  return result.updateId === undefined
    ? event.payload.environment.serverVersion === result.targetVersion
    : event.payload.updateOutcome?.id === result.updateId;
}

/**
 * `acceptedAt` is the `ready.at` of the process that accepted the update. A launcher host
 * that comes back as any other process ends the wait, so validation can reject a missing
 * or foreign outcome instead of timing out.
 */
function matchesServerUpdateResumeEvent(
  result: ServerSelfUpdateResult,
  event: ServerLifecycleStreamReadyEvent,
  acceptedAt?: string,
): boolean {
  return (
    (result.method === "desktop-app" && result.desktopUpdateToken !== undefined) ||
    matchesServerUpdateReadyEvent(result, event) ||
    (result.updateId !== undefined && acceptedAt !== undefined && event.payload.at !== acceptedAt)
  );
}

export function validateServerUpdateReadyEvent(
  result: ServerSelfUpdateResult,
  event: ServerLifecycleStreamReadyEvent,
): Effect.Effect<void, ServerUpdateTerminalError> {
  if (result.updateId === undefined) return Effect.void;
  const reported = event.payload.updateOutcome;
  const outcome = reported?.id === result.updateId ? reported : undefined;
  if (
    outcome?.status === "committed" &&
    outcome.targetVersion === result.targetVersion &&
    event.payload.environment.serverVersion === result.targetVersion
  ) {
    return Effect.void;
  }
  return Effect.fail(
    new ServerUpdateTerminalError({
      targetVersion: result.targetVersion,
      status: outcome?.status ?? "failed",
      reason:
        outcome?.reason ??
        "The service launcher resumed without committing the requested server version.",
    }),
  );
}

/**
 * The sleep before each nudge is the pacer: a connection that fails instantly
 * re-enters backoff immediately and would otherwise spin a tight retry loop.
 *
 * Callers fork this as a child of the update command so it is interrupted as
 * soon as the update settles, whether it succeeds, fails, or times out.
 */
export function nudgeReconnectDuringUpdateRestart(input: {
  readonly stateChanges: Stream.Stream<
    {
      readonly phase: string;
      readonly lastFailure?: { readonly reason: string } | null;
    },
    unknown
  >;
  readonly retryNow: Effect.Effect<void>;
  readonly interval?: Duration.Duration;
}): Effect.Effect<void> {
  return input.stateChanges.pipe(
    Stream.filter(
      (state) =>
        state.phase === "backoff" ||
        (state.phase === "blocked" && state.lastFailure?.reason === "authentication"),
    ),
    Stream.runForEach(() =>
      Effect.sleep(input.interval ?? Duration.seconds(1)).pipe(Effect.andThen(input.retryNow)),
    ),
    Effect.timeoutOption(SERVER_UPDATE_RESUME_TIMEOUT),
    Effect.ignore,
  );
}

function waitForNextEnvironmentReconnect<E>(
  stateChanges: Stream.Stream<{ readonly phase: string }, E>,
): Effect.Effect<void, E> {
  return stateChanges.pipe(
    Stream.dropWhile((state) => state.phase === "connected"),
    Stream.filter((state) => state.phase === "connected"),
    Stream.runHead,
    Effect.asVoid,
  );
}

const runDesktopCommitWithReconnectObserver = Effect.fn("runDesktopCommitWithReconnectObserver")(
  function* <EState, ECommit>(
    stateChanges: Stream.Stream<{ readonly phase: string }, EState>,
    commit: Effect.Effect<void, ECommit>,
  ) {
    const armed = yield* Deferred.make<void>();
    const reconnected = yield* Deferred.make<void>();
    const observer = yield* stateChanges.pipe(
      Stream.tap(() => Deferred.succeed(armed, undefined)),
      waitForNextEnvironmentReconnect,
      Effect.andThen(Deferred.succeed(reconnected, undefined)),
      Effect.forkChild,
    );
    yield* Deferred.await(armed);
    const commitExit = yield* commit.pipe(Effect.exit);
    if (Exit.isSuccess(commitExit)) {
      yield* Fiber.interrupt(observer);
      return;
    }
    if (!isLegacyUpdateHandoffLoss(commitExit.cause)) {
      yield* Fiber.interrupt(observer);
      return yield* Effect.failCause(commitExit.cause);
    }
    yield* Deferred.await(reconnected).pipe(Effect.timeout(SERVER_UPDATE_RESUME_TIMEOUT));
    return yield* Effect.failCause(commitExit.cause);
  },
);

export const waitForDesktopUpdateTarget = Effect.fn("waitForDesktopUpdateTarget")(function* <
  EReady,
  ECommit,
>(
  targetVersion: string,
  nextReady: Effect.Effect<ServerLifecycleStreamReadyEvent, EReady>,
  retryCommit: Effect.Effect<void, ECommit>,
): Effect.fn.Return<ServerLifecycleStreamReadyEvent, EReady | ECommit | ServerUpdateTerminalError> {
  const maxCommitAttempts = 3;
  for (let attempt = 1; attempt <= maxCommitAttempts; attempt += 1) {
    const ready = yield* nextReady;
    if (ready.payload.environment.serverVersion === targetVersion) return ready;
    if (attempt === maxCommitAttempts) break;
    const retryExit = yield* retryCommit.pipe(Effect.exit);
    if (Exit.isSuccess(retryExit)) break;
    if (!isLegacyUpdateHandoffLoss(retryExit.cause)) {
      return yield* Effect.failCause(retryExit.cause);
    }
  }
  return yield* new ServerUpdateTerminalError({
    targetVersion,
    status: "failed",
    reason: DESKTOP_RESUMED_WITHOUT_UPDATE,
  });
});

function serverUpdateStateForProgressEvent(
  fromVersion: string,
  targetVersion: string,
  event: ServerSelfUpdateProgressEvent,
): Extract<ServerUpdateState, { status: "running" }> {
  return {
    status: "running",
    stage:
      event.type !== "complete"
        ? event.stage
        : event.result.method === "desktop-app" && event.result.desktopUpdateToken !== undefined
          ? "installing"
          : "resuming",
    fromVersion,
    targetVersion,
    ...(event.type === "complete" && event.result.updateId !== undefined
      ? { updateId: event.result.updateId }
      : {}),
  };
}

function serverUpdateStateForServerVersion(
  state: ServerUpdateState,
  serverVersion: string | null,
): ServerUpdateState {
  return state.status === "idle" ||
    state.status === "running" ||
    serverVersion === null ||
    state.fromVersion === serverVersion
    ? state
    : IDLE_SERVER_UPDATE_STATE;
}

function serverUpdateFailureMessage(error: unknown, resolve: M = mSource): string {
  return error instanceof Error
    ? (thrownErrorMessage(error, resolve) ?? error.message)
    : resolve(msg("Server update failed."));
}

/** The failed state's `message` and, when the text is ours, its marked text. */
export function serverUpdateFailure(error: unknown): {
  readonly message: string;
  readonly i18nMessage?: MarkedText;
} {
  const i18nMessage =
    error instanceof Error ? errorI18nMessage(error) : [msg("Server update failed.")];
  return i18nMessage === undefined
    ? { message: serverUpdateFailureMessage(error) }
    : { message: serverUpdateFailureMessage(error), i18nMessage };
}

/** Marked text for a desktop app whose build track differs from its saved update track. */
export function desktopTrackMismatchText(mismatch: {
  readonly buildChannel: DesktopUpdateChannel;
  readonly savedChannel: DesktopUpdateChannel;
}): string | Msg {
  return msg`This ${select({ build: mismatch.buildChannel }, { nightly: "Nightly", other: "Stable" })} build can't update from the ${select({ saved: mismatch.savedChannel }, { nightly: "Nightly", other: "Stable" })} track on its own. Switch the update track back to ${select({ build: mismatch.buildChannel }, { nightly: "Nightly", other: "Stable" })}, or use Review beside Update track to retry the switch to ${select({ saved: mismatch.savedChannel }, { nightly: "Nightly", other: "Stable" })}.`;
}

const isServerSelfUpdateError = Schema.is(ServerSelfUpdateError);

/** Gives a host's track mismatch marked text; older hosts send only the English `reason`. */
export function localizeServerSelfUpdateError<E>(error: E): E {
  if (!isServerSelfUpdateError(error) || error.trackMismatch === undefined) return error;
  return withI18nMessage(
    error,
    msg("Server update failed:"),
    desktopTrackMismatchText(error.trackMismatch),
  );
}

export function serverUpdateFailureText(
  state: Extract<ServerUpdateState, { status: "failed" }>,
  resolve: M = mSource,
): string {
  return state.i18nMessage === undefined
    ? state.message
    : resolveMarkedText(state.i18nMessage, resolve);
}

const MORE_INFO_TRAILER_RE = /\s+More info:\s+(https:\/\/\S+)\s*$/;
const T3_DOCS_ORIGIN = "https://github.com";
const T3_DOCS_PATH_PREFIX = "/pingdotgg/t3code/blob/main/docs/";

export interface MoreInfoLinkParts {
  readonly text: string;
  readonly moreInfoUrl: string | null;
}

/** Splits a trailing `More info: https://...` T3 docs link from a server error string. */
export function splitMoreInfoLink(message: string): MoreInfoLinkParts {
  const match = MORE_INFO_TRAILER_RE.exec(message);
  if (match === null) return { text: message, moreInfoUrl: null };
  const candidate = match[1]!.replace(/[.),;:!?]+$/, "");
  try {
    const parsed = new URL(candidate);
    if (
      parsed.origin !== T3_DOCS_ORIGIN ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      !parsed.pathname.startsWith(T3_DOCS_PATH_PREFIX)
    ) {
      return { text: message, moreInfoUrl: null };
    }
    return {
      text: message.slice(0, match.index),
      moreInfoUrl: parsed.href,
    };
  } catch {
    return { text: message, moreInfoUrl: null };
  }
}

/** Why the server refuses to install `targetVersion` until it restarts; null when it may install. */
export function refusedUpdateReason(
  config: Pick<ServerConfig, "refusedUpdates"> | null | undefined,
  targetVersion: string,
): string | null {
  return (
    config?.refusedUpdates?.find((refusal) => refusal.targetVersion === targetVersion)?.reason ??
    null
  );
}

function isRpcSocketError(error: unknown): boolean {
  if (!isRpcClientError(error)) {
    return false;
  }
  switch (error.reason._tag) {
    case "SocketReadError":
    case "SocketWriteError":
    case "SocketCloseError":
      return true;
    default:
      return false;
  }
}

export function isLegacyUpdateHandoffLoss(cause: Cause.Cause<unknown>): boolean {
  if (Cause.hasInterruptsOnly(cause)) {
    return true;
  }
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every((reason) => Cause.isFailReason(reason) && isRpcSocketError(reason.error))
  );
}

export function resolveServerUpdateProgressResult<E>(
  targetVersion: string,
  terminal: Option.Option<ServerSelfUpdateResult>,
  streamExit: Exit.Exit<void, E>,
  accepted?: ServerSelfUpdateResult,
): Effect.Effect<ServerSelfUpdateResult, E | ServerUpdateProgressIncompleteError> {
  if (
    Option.isSome(terminal) &&
    (Exit.isSuccess(streamExit) || isLegacyUpdateHandoffLoss(streamExit.cause))
  ) {
    return Effect.succeed(terminal.value);
  }
  if (Exit.isFailure(streamExit)) {
    if (accepted !== undefined && isLegacyUpdateHandoffLoss(streamExit.cause)) {
      return Effect.succeed(accepted);
    }
    return Effect.failCause(streamExit.cause);
  }
  return Effect.fail(new ServerUpdateProgressIncompleteError({ targetVersion }));
}

/** What `runServerUpdate` needs from its caller besides the environment registry. */
export interface ServerUpdateRunOptions {
  readonly target: ServerUpdateTarget;
  /** The environment's config as the client has it now; read at the start and again on accept. */
  readonly currentConfig: () => ServerConfig | null;
  /** Receives each progress state; the run ends idle on success or interruption, else failed. */
  readonly setState: (state: ServerUpdateState) => Effect.Effect<void>;
  /** Completes once the config writes queued before the update have settled. */
  readonly awaitQueuedConfigWrites: Effect.Effect<void>;
}

/**
 * Updates one environment's server and waits until it is back on the target: follows the
 * progress stream, commits a desktop host's prepared update with its token, nudges the
 * reconnect, and validates the resumed process. apps/web wraps it in an atom command; clients
 * without atoms call it directly.
 */
const runServerUpdate = Effect.fn("ServerUpdate.run")(function (options: ServerUpdateRunOptions) {
  const { target, setState } = options;
  let targetVersion = target.input.targetVersion;
  let fromVersion = options.currentConfig()?.environment.serverVersion ?? targetVersion;
  let currentStage: ServerUpdateStage = "downloading";
  let desktopCommitLostTransport = false;

  return Effect.gen(function* () {
    yield* setState({
      status: "running",
      stage: currentStage,
      fromVersion,
      targetVersion,
    });
    const environmentRegistry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const desktopCommitStarting = yield* Deferred.make<void>();
    const desktopReconnectObserverArmed = yield* Deferred.make<void>();
    const desktopReconnected = yield* Deferred.make<void>();
    let accepting: { readonly session: RpcSession; readonly at: string } | undefined;
    let acceptedAt: string | undefined;
    // The baseline only describes the accepting process if the request rides its session,
    // so the session read here is the one the request is sent on.
    const acceptingSession = currentSession().pipe(
      Effect.tap((session) =>
        Effect.sync(() => {
          acceptedAt = accepting?.session === session ? accepting.at : undefined;
        }),
      ),
    );
    yield* Deferred.await(desktopCommitStarting).pipe(
      Effect.andThen(
        environmentRegistry.stateChanges(target.environmentId).pipe(
          Stream.tap(() => Deferred.succeed(desktopReconnectObserverArmed, undefined)),
          Stream.dropWhile((state) => state.phase === "connected"),
          Stream.filter((state) => state.phase === "connected"),
          Stream.runHead,
        ),
      ),
      Effect.andThen(Deferred.succeed(desktopReconnected, undefined)),
      Effect.forkChild,
    );
    yield* options.awaitQueuedConfigWrites;
    const result = yield* Effect.gen(function* () {
      const currentConfig = options.currentConfig();
      fromVersion = currentConfig?.environment.serverVersion ?? targetVersion;
      yield* setState({
        status: "running",
        stage: currentStage,
        fromVersion,
        targetVersion,
      });
      // Only launcher updates carry an updateId. Read before the request so a ready from
      // after it can never pose as the accepting process.
      if (currentConfig?.environment.capabilities.serverSelfUpdate === "boot-service") {
        accepting = yield* environmentRegistry
          .followStream(
            target.environmentId,
            subscribeDynamicWithSession(WS_METHODS.subscribeServerLifecycle, () =>
              Effect.succeed({}),
            ),
          )
          .pipe(
            Stream.filter(
              (entry): entry is readonly [RpcSession, ServerLifecycleStreamReadyEvent] =>
                entry[1].type === "ready",
            ),
            Stream.map(([session, ready]) => ({ session, at: ready.payload.at })),
            Stream.runHead,
            Effect.timeoutOption(SERVER_UPDATE_ACCEPTING_READY_TIMEOUT),
            Effect.map((head) => Option.getOrUndefined(Option.flatten(head))),
            Effect.orElseSucceed(() => undefined),
          );
      }

      const supportsProgress =
        currentConfig?.environment.capabilities.serverSelfUpdateProgress === true;
      let updateResult: ServerSelfUpdateResult;
      if (supportsProgress) {
        let receivedProgress = false;
        const terminal = yield* Ref.make<Option.Option<ServerSelfUpdateResult>>(Option.none());
        const streamExit = yield* environmentRegistry
          .runStream(
            target.environmentId,
            Stream.unwrap(
              acceptingSession.pipe(
                Effect.map((session) =>
                  runStreamInSession(
                    session,
                    WS_METHODS.serverUpdateServerWithProgress,
                    target.input,
                  ),
                ),
              ),
            ),
          )
          .pipe(
            Stream.runForEach((event) =>
              Effect.suspend(() => {
                receivedProgress ||= event.type === "progress";
                const state = serverUpdateStateForProgressEvent(fromVersion, targetVersion, event);
                currentStage = state.stage;
                return setState(state);
              }).pipe(
                Effect.andThen(
                  event.type === "complete"
                    ? Ref.set(terminal, Option.some(event.result))
                    : Effect.void,
                ),
              ),
            ),
            Effect.exit,
          );
        const selfUpdateMethod = currentConfig?.environment.capabilities.serverSelfUpdate;
        // Desktop preparation needs its terminal commit token.
        const accepted =
          receivedProgress &&
          (selfUpdateMethod === "boot-service" || selfUpdateMethod === "respawn")
            ? { targetVersion, method: selfUpdateMethod }
            : undefined;
        updateResult = yield* resolveServerUpdateProgressResult(
          targetVersion,
          yield* Ref.get(terminal),
          streamExit,
          accepted,
        );
      } else {
        const selfUpdateMethod = currentConfig?.environment.capabilities.serverSelfUpdate;
        const exit = yield* environmentRegistry
          .run(
            target.environmentId,
            acceptingSession.pipe(
              Effect.flatMap((session) =>
                requestInSession(session, WS_METHODS.serverUpdateServer, target.input),
              ),
            ),
          )
          .pipe(Effect.exit);
        if (Exit.isSuccess(exit)) {
          updateResult = exit.value;
        } else if (
          (selfUpdateMethod === "boot-service" || selfUpdateMethod === "respawn") &&
          isLegacyUpdateHandoffLoss(exit.cause)
        ) {
          // Older servers can tear down the transport before their
          // unary acknowledgement arrives. Treat only that transport
          // loss as a handoff, then prove it by waiting for target ready.
          updateResult = { targetVersion, method: selfUpdateMethod };
        } else {
          return yield* Effect.failCause(exit.cause);
        }
      }

      if (updateResult.method === "desktop-app" && updateResult.desktopUpdateToken !== undefined) {
        yield* Deferred.succeed(desktopCommitStarting, undefined);
        yield* Deferred.await(desktopReconnectObserverArmed);
        const commitExit = yield* environmentRegistry
          .run(
            target.environmentId,
            request(WS_METHODS.serverCommitDesktopUpdate, {
              requestId: updateResult.desktopUpdateToken,
            }),
          )
          .pipe(Effect.exit);
        if (Exit.isFailure(commitExit) && !isLegacyUpdateHandoffLoss(commitExit.cause)) {
          return yield* Effect.failCause(commitExit.cause);
        }
        desktopCommitLostTransport = Exit.isFailure(commitExit);
      }

      targetVersion = updateResult.targetVersion;

      currentStage = "resuming";
      yield* setState({
        status: "running",
        stage: currentStage,
        fromVersion,
        targetVersion,
        ...(updateResult.updateId === undefined ? {} : { updateId: updateResult.updateId }),
      });
      return updateResult;
    }).pipe(Effect.mapError(localizeServerSelfUpdateError));

    // A track switch's desktop host already on its track's newest build only saved the
    // track; nothing restarts.
    if (
      result.method === "desktop-app" &&
      result.desktopUpdateToken === undefined &&
      result.targetVersion === fromVersion
    ) {
      yield* setState(IDLE_SERVER_UPDATE_STATE);
      return result;
    }

    yield* nudgeReconnectDuringUpdateRestart({
      stateChanges: environmentRegistry.stateChanges(target.environmentId),
      retryNow: environmentRegistry.retryNow(target.environmentId),
    }).pipe(Effect.forkChild);

    if (result.method === "desktop-app" && desktopCommitLostTransport) {
      yield* Deferred.await(desktopReconnected).pipe(Effect.timeout(SERVER_UPDATE_RESUME_TIMEOUT));
    }

    const waitForReady = environmentRegistry
      .followStream(target.environmentId, subscribe(WS_METHODS.subscribeServerLifecycle, {}))
      .pipe(
        Stream.filter(
          (event): event is ServerLifecycleStreamReadyEvent =>
            event.type === "ready" && matchesServerUpdateResumeEvent(result, event, acceptedAt),
        ),
        Stream.runHead,
        Effect.timeoutOption(SERVER_UPDATE_RESUME_TIMEOUT),
        Effect.map(Option.flatten),
      );
    const nextReady = waitForReady.pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            new ServerUpdateResumeTimeoutError({
              environmentId: target.environmentId,
              targetVersion,
            }),
          onSome: Effect.succeed,
        }),
      ),
    );
    const desktopUpdateToken = result.desktopUpdateToken;
    const resumed =
      result.method === "desktop-app" && desktopUpdateToken !== undefined
        ? yield* waitForDesktopUpdateTarget(
            result.targetVersion,
            nextReady,
            runDesktopCommitWithReconnectObserver(
              environmentRegistry.stateChanges(target.environmentId),
              environmentRegistry
                .run(
                  target.environmentId,
                  request(WS_METHODS.serverCommitDesktopUpdate, {
                    requestId: desktopUpdateToken,
                  }),
                )
                .pipe(Effect.asVoid),
            ),
          )
        : yield* nextReady;
    yield* validateServerUpdateReadyEvent(result, resumed);

    yield* setState(IDLE_SERVER_UPDATE_STATE);
    return result;
  }).pipe(
    Effect.onExit((exit) => {
      if (Exit.isSuccess(exit)) {
        return Effect.void;
      }
      if (Cause.hasInterruptsOnly(exit.cause)) {
        return setState(IDLE_SERVER_UPDATE_STATE);
      }
      return setState({
        status: "failed",
        stage: currentStage,
        fromVersion,
        targetVersion,
        ...serverUpdateFailure(Cause.squash(exit.cause)),
      });
    }),
  );
});

const USAGE_STALE_TIME_MS = 2 * 60_000;
const USAGE_IDLE_TTL_MS = 30 * 60_000;
const USAGE_MAX_STALE_MS = 60_000;

const baseUsageSummaryPersistence = persistQuery(UsageSummary);
const isHourlyUsagePersistenceKey = (key: string) => key.includes('"resolution":"hour"');
const usageSummaryPersistence: QueryPersistence<UsageSummary> = {
  load: (environmentId, key) =>
    isHourlyUsagePersistenceKey(key)
      ? Effect.succeedNone
      : baseUsageSummaryPersistence
          .load(environmentId, key)
          .pipe(
            Effect.map(
              Option.filter(
                (summary) =>
                  summary.contractVersion === USAGE_CONTRACT_VERSION &&
                  summary.notModified !== true,
              ),
            ),
          ),
  save: (environmentId, key, value) =>
    isHourlyUsagePersistenceKey(key) ||
    value.notModified === true ||
    value.sources.some((source) => source.refreshing === true)
      ? Effect.void
      : baseUsageSummaryPersistence.save(environmentId, key, value),
};

const agentMcpServersOffWriting = new Map<EnvironmentId, ReadonlyArray<string>>();

/**
 * Settings arrays are replaced whole and the settings stream lags a write, so each turn-off or
 * turn-on builds on this client's previous write until it settles. Another device can still race.
 */
export async function writeAgentMcpServerOff<A>(
  environmentId: EnvironmentId,
  current: ReadonlyArray<string>,
  change: { readonly server: string; readonly off: boolean },
  write: (disabledAgentMcpServers: ReadonlyArray<string>) => Promise<A>,
): Promise<A> {
  const base = agentMcpServersOffWriting.get(environmentId) ?? current;
  const others = base.filter((name) => name !== change.server);
  const next = change.off ? [...others, change.server] : others;
  agentMcpServersOffWriting.set(environmentId, next);
  try {
    return await write(next);
  } finally {
    if (agentMcpServersOffWriting.get(environmentId) === next) {
      agentMcpServersOffWriting.delete(environmentId);
    }
  }
}

/** The settings that decide how thread lists show an environment's rows. */
export type ThreadListSettings = Pick<
  ServerSettings,
  "hideTaggedThreads" | "hiddenThreadTags" | "threadGroupsEnabled" | "snoozePresets"
>;

/** Null while hiding is off. */
function hiddenTagsOf(settings: ThreadListSettings): ReadonlyArray<string> | null {
  if (!settings.hideTaggedThreads) return null;
  // Tags are trimmed on write; trim hand-edited entries so " private" still matches.
  const tags = settings.hiddenThreadTags.map((tag) => tag.trim()).filter((tag) => tag !== "");
  return tags.length > 0 ? tags : null;
}

/**
 * The config subscription's options come from `EnvironmentServers.layer`, which takes the
 * session's own options so only one config subscription opens per environment.
 */
export function createServerEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry.EnvironmentRegistry
    | Persistence.EnvironmentCacheStore
    | EnvironmentServers.EnvironmentServers
    | R,
    E
  >,
  options: {
    readonly initialConfigValueAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<ServerConfig | null>;
    /** Machine refresh replies carry no providers; the config stream already delivers them. */
    readonly omitRefreshedProviders?: boolean;
    /**
     * For a host that shows thread rows before it reads any config: what it knows of these settings
     * by then. Used only while an environment's config is not read, so hidden threads never show.
     * Each config that is read replaces its entry, so a list that opens later starts from that.
     */
    readonly startupListSettingsAtom?: Atom.Atom<Map<EnvironmentId, ThreadListSettings>>;
  },
) {
  const configScheduler = createAtomCommandScheduler();
  const updateScheduler = createAtomCommandScheduler();
  // A manual Refresh holds its own query's reads until new rates land, then forces them past the
  // server's scan reuse until it settles. Reads of other windows or registries are untouched.
  const usageRefreshes = new WeakMap<
    AtomRegistry.AtomRegistry,
    Map<string, { readonly ready: Deferred.Deferred<boolean>; readonly done: Promise<void> }>
  >();
  const usageRefreshKey = (environmentId: EnvironmentId, input: UsageSummaryInput) =>
    JSON.stringify([environmentId, input]);
  const configConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  // The runtime provides the service; a command's execute cannot require it.
  const configSubscription = Effect.map(
    Effect.serviceOption(EnvironmentServers.EnvironmentServers),
    Option.match({
      onNone: (): EnvironmentServers.ServerConfigSubscriptionOptions => ({}),
      onSome: (servers) => servers.subscription,
    }),
  );
  const requestsKeybindingsOverridesOnly = Effect.map(
    configSubscription,
    (subscription) =>
      subscription.omitKeybindings !== true && subscription.keybindingsOverridesOnly === true,
  );
  const configProjectionSourceFamily = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      Stream.unwrap(
        Effect.map(EnvironmentServers.EnvironmentServers, (servers) =>
          servers.projection(environmentId),
        ),
      ),
    ),
  );
  /** True once the cached config is read, also when none was saved. */
  const configCacheReadAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => !AsyncResult.isInitial(get(configProjectionSourceFamily(environmentId)))),
  );
  const configProjectionStreamFamily = Atom.family((environmentId: EnvironmentId) =>
    groupUpdates(configProjectionSourceFamily(environmentId)),
  );
  const configProjectionFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const current = get(configProjectionStreamFamily(environmentId));
      return AsyncResult.flatMap(current, (projection) =>
        Option.match(projection, {
          onNone: () => AsyncResult.initial(current.waiting),
          onSome: (value) => AsyncResult.success(value, { waiting: current.waiting }),
        }),
      );
    }).pipe(Atom.withLabel(`environment-data:server:config-projection:${environmentId}`)),
  );
  const configProjection = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeServerConfig>;
  }) => configProjectionFamily(target.environmentId);
  const EMPTY_FETCHED_SNAPSHOTS: ReadonlyArray<FetchedWorkspaceSnapshot> = [];
  const fetchedWorkspaceSnapshotsResultAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      Stream.unwrap(
        Effect.map(EnvironmentServers.EnvironmentServers, (servers) =>
          servers.workspaceSnapshots(environmentId),
        ),
      ),
      { initialValue: EMPTY_FETCHED_SNAPSHOTS },
    ),
  );
  const fetchedWorkspaceSnapshotsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      AsyncResult.getOrElse(
        get(fetchedWorkspaceSnapshotsResultAtom(environmentId)),
        () => EMPTY_FETCHED_SNAPSHOTS,
      ),
    ).pipe(Atom.withLabel(`environment-data:server:fetched-workspace-snapshots:${environmentId}`)),
  );
  const EMPTY_SKILL_MENTIONS: ReadonlyArray<EnvironmentServers.RetainedSkillMentions> = [];
  const skillMentionsResultAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      Stream.unwrap(
        Effect.map(EnvironmentServers.EnvironmentServers, (servers) =>
          servers.skillMentions(environmentId),
        ),
      ),
      { initialValue: EMPTY_SKILL_MENTIONS },
    ),
  );
  const skillMentionsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      AsyncResult.getOrElse(
        get(skillMentionsResultAtom(environmentId)),
        () => EMPTY_SKILL_MENTIONS,
      ),
    ).pipe(Atom.withLabel(`environment-data:server:skill-mentions:${environmentId}`)),
  );
  const emptyConfigAtom = Atom.make<ServerConfig | null>(null).pipe(
    Atom.withLabel("environment-data:server:config:empty"),
  );
  const configValueAtom = Atom.family((environmentId: EnvironmentId | null) => {
    if (environmentId === null) {
      return emptyConfigAtom;
    }
    const resolve = makeServerConfigValueResolver();
    return Atom.make((get): ServerConfig | null =>
      resolve(
        AsyncResult.getOrElse(get(configProjection({ environmentId, input: {} })), () => null),
        get(options.initialConfigValueAtom(environmentId)),
        get(fetchedWorkspaceSnapshotsAtom(environmentId)),
      ),
    ).pipe(Atom.withLabel(`environment-data:server:config:${environmentId}`));
  });
  const updateStateValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      serverUpdateStateForServerVersion(
        get(serverUpdateStateAtom(environmentId)),
        get(configValueAtom(environmentId))?.environment.serverVersion ?? null,
      ),
    ).pipe(Atom.withLabel(`environment-data:server:update-state-value:${environmentId}`)),
  );
  const updateStateAtom = (environmentId: EnvironmentId | null) =>
    environmentId === null ? EMPTY_SERVER_UPDATE_STATE_ATOM : updateStateValueAtom(environmentId);
  const updateServer = createRuntimeCommand<
    EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore | R,
    E,
    ServerUpdateTarget,
    ServerSelfUpdateResult,
    unknown
  >(runtime, {
    label: "environment-data:server:update-server",
    scheduler: updateScheduler,
    concurrency: configConcurrency,
    execute: Effect.fn("ServerUpdate.updateServer")(function (target, atomRegistry) {
      const stateAtom = serverUpdateStateAtom(target.environmentId);
      return runServerUpdate({
        target,
        currentConfig: () => atomRegistry.get(configValueAtom(target.environmentId)),
        setState: (state) => Effect.sync(() => atomRegistry.set(stateAtom, state)),
        // Only passes through the config lane: holding it for the download would stall every
        // settings save until the restart, which then fails them.
        awaitQueuedConfigWrites: configScheduler.schedule(
          atomRegistry,
          configConcurrency,
          target,
          Effect.void,
        ),
      });
    }),
  });
  const settingsValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(configValueAtom(environmentId))?.settings ?? null).pipe(
      Atom.withLabel(`environment-data:server:settings:${environmentId}`),
    ),
  );
  const listSettings = (
    get: Atom.AtomContext,
    environmentId: EnvironmentId,
  ): { readonly settings: ThreadListSettings | null; readonly fromConfig: boolean } => {
    const settings = get(settingsValueAtom(environmentId));
    const lastKnown =
      options.startupListSettingsAtom === undefined
        ? undefined
        : get(options.startupListSettingsAtom);
    if (settings === null) {
      return { settings: lastKnown?.get(environmentId) ?? null, fromConfig: false };
    }
    lastKnown?.set(environmentId, settings);
    return { settings, fromConfig: true };
  };
  const hiddenThreadTagsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const { settings, fromConfig } = listSettings(get, environmentId);
      const next = { tags: settings === null ? null : hiddenTagsOf(settings), fromConfig };
      // Only a filter that no config has confirmed yet may use a replacement cache.
      const previous = Option.getOrUndefined(get.self<typeof next>());
      if (previous?.fromConfig !== true) return next;
      if (!fromConfig) return previous;
      if (get(options.initialConfigValueAtom(environmentId)) === null) {
        const projection = get(configProjectionFamily(environmentId));
        if (!AsyncResult.isSuccess(projection) || projection.value.source === "cache")
          return previous;
      }
      return next;
    }).pipe(
      Atom.setIdleTTL(0),
      Atom.map(({ tags }) => tags),
      // Trimming makes a new array on every settings push; keep equal lists stable.
      Atom.withEquality(
        (a: ReadonlyArray<string> | null, b: ReadonlyArray<string> | null) =>
          a === b ||
          (a !== null &&
            b !== null &&
            a.length === b.length &&
            a.every((tag, index) => tag === b[index])),
      ),
      Atom.withLabel(`environment-data:server:hidden-thread-tags:${environmentId}`),
    ),
  );
  /**
   * True until `hiddenThreadTagsAtom` knows the filter, or that no config is saved. Follows the
   * shown config, which can come later than `configCacheReadAtom` (see `groupUpdates`).
   */
  const hiddenThreadTagsUnreadAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        listSettings(get, environmentId).settings === null &&
        AsyncResult.isInitial(get(configProjectionStreamFamily(environmentId))),
    ).pipe(Atom.withLabel(`environment-data:server:hidden-thread-tags-unread:${environmentId}`)),
  );
  /** Whether the environment's Labs → Thread groups setting is on. Off until its config loads. */
  const threadGroupsEnabledAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) => listSettings(get, environmentId).settings?.threadGroupsEnabled === true,
    ).pipe(Atom.withLabel(`environment-data:server:thread-groups-enabled:${environmentId}`)),
  );
  const usagePricesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const overrides = get(settingsValueAtom(environmentId))?.usagePriceOverrides ?? {};
      // Only changed prices should trigger another transcript scan. Settings
      // snapshots can recreate the same mapping in a different property order.
      return JSON.stringify(
        Object.keys(overrides)
          .sort()
          .map((model) => {
            const price = overrides[model]!;
            return [
              model,
              price.inputCostPerMillionTokens,
              price.outputCostPerMillionTokens,
              price.cacheReadCostPerMillionTokens,
              price.cacheWriteCostPerMillionTokens,
            ];
          }),
      );
    }).pipe(Atom.withLabel(`environment-data:server:usage-prices:${environmentId}`)),
  );
  const usageScanSettingsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const settings = get(settingsValueAtom(environmentId));
      const aliases = settings?.usageModelAliases ?? {};
      const instances = settings?.providerInstances ?? {};
      return JSON.stringify([
        get(usagePricesAtom(environmentId)),
        Object.keys(aliases)
          .sort()
          .map((model) => [model, aliases[model]]),
        // The server scans only enabled instances whose usage access is allowed.
        Object.entries(instances)
          .map(([id, instance]) => [
            id,
            resolveProviderInstanceEnabled(instance),
            instance.usageAccess,
          ])
          .sort(([a], [b]) => String(a).localeCompare(String(b))),
      ]);
    }).pipe(Atom.withLabel(`environment-data:server:usage-scan-settings:${environmentId}`)),
  );
  // Settings snapshots rebuild the filter object; only a changed filter should touch the Usage tab.
  const usageModelFilterAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(settingsValueAtom(environmentId))?.usageModelFilter).pipe(
      Atom.withEquality((a, b) => JSON.stringify(a) === JSON.stringify(b)),
      Atom.withLabel(`environment-data:server:usage-model-filter:${environmentId}`),
    ),
  );
  const providersValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(configValueAtom(environmentId))?.providers ?? null).pipe(
      Atom.withLabel(`environment-data:server:providers:${environmentId}`),
    ),
  );
  // A server picks an instance's installer when it is watched. Only Codex on a ChatGPT connection,
  // which runs a download of T3 Code's own, reports its folders.
  const providerInstallerAtom = Atom.family((key: string) => {
    const [environmentId, instanceId] = JSON.parse(key) as [EnvironmentId, string];
    return Atom.make((get) => {
      const provider = get(providersValueAtom(environmentId))?.find(
        (candidate) => candidate.instanceId === instanceId,
      );
      return provider && provider.runtimePaths !== undefined;
    });
  });
  // Changes only when what `tools.list` reads does: MCP/skill settings or providers' skill scans.
  const toolsListInputs = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const settings = get(settingsValueAtom(environmentId));
      const providers = get(providersValueAtom(environmentId));
      return {
        mcpServers: settings?.mcpServers ?? null,
        disabledSkills: settings?.disabledSkills ?? null,
        projectToolOverrides:
          settings === null
            ? null
            : Object.fromEntries(
                Object.entries(settings.projectSettingsOverrides).flatMap(([projectId, override]) =>
                  override.mcpServers === undefined && override.disabledSkills === undefined
                    ? []
                    : [
                        [
                          projectId,
                          {
                            mcpServers: override.mcpServers,
                            disabledSkills: override.disabledSkills,
                          },
                        ],
                      ],
                ),
              ),
        providers:
          providers?.map((provider) => ({
            instanceId: provider.instanceId,
            enabled: provider.enabled,
            skills: provider.skills,
            workspaceSnapshots: provider.workspaceSnapshots?.map((snapshot) => ({
              cwd: snapshot.cwd,
              skills: snapshot.skills,
            })),
          })) ?? null,
      };
    }).pipe(Atom.withEquality(sameData)),
  );
  const mcpGatewayInputs = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const settings = get(settingsValueAtom(environmentId));
      return {
        mcpServers: settings?.mcpServers ?? null,
        secretProviders: settings?.secretProviders ?? null,
        revision: get(mcpGatewayRevision(environmentId)),
      };
    }).pipe(Atom.withEquality(sameData)),
  );
  /** A project's own servers on top: an agent can add or remove one while Settings shows them. */
  const projectMcpGatewayInputs = Atom.family((key: string) => {
    const [environmentId, projectId] = JSON.parse(key) as [EnvironmentId, ProjectId];
    return Atom.make((get) => ({
      environment: get(mcpGatewayInputs(environmentId)),
      mcpServers:
        get(settingsValueAtom(environmentId))?.projectSettingsOverrides[projectId]?.mcpServers ??
        null,
    })).pipe(Atom.withEquality(sameData));
  });
  // Only which servers sit at which addresses, and sign-ins, change an icon; other settings don't.
  const mcpServerIconInputs = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const servers = get(settingsValueAtom(environmentId))?.mcpServers ?? {};
      const addresses = Object.entries(servers)
        .map(([name, config]) =>
          config.transport.type === "http" ? `${name} ${config.transport.url}` : name,
        )
        .sort()
        .join("\n");
      return `${get(mcpGatewayRevision(environmentId))}\n${addresses}`;
    }),
  );
  const bumpMcpGateway = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => bumpMcpGatewayRevision(registry, environmentId));
  const lifecycleStateFamily = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(
        Stream.unwrap(
          Effect.map(EnvironmentServers.EnvironmentServers, (servers) =>
            servers.lifecycle(environmentId),
          ),
        ),
        { initialValue: EMPTY_SERVER_LIFECYCLE_STATE },
      )
      .pipe(Atom.withLabel(`environment-data:server:lifecycle-state:${environmentId}`)),
  );
  const welcomeFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      mapLifecycleResult(get(lifecycleStateFamily(environmentId)), resolveServerWelcomeState),
    ).pipe(
      Atom.withEquality(Equal.equals),
      Atom.withLabel(`environment-data:server:welcome:${environmentId}`),
    ),
  );
  const updateOutcomeFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      mapLifecycleResult(get(lifecycleStateFamily(environmentId)), (state) =>
        Option.getOrNull(state.updateOutcome),
      ),
    ).pipe(
      Atom.withEquality(Equal.equals),
      Atom.withLabel(`environment-data:server:update-outcome:${environmentId}`),
    ),
  );
  const legacyThreadMigrationFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      mapLifecycleResult(get(lifecycleStateFamily(environmentId)), (state) =>
        Option.getOrNull(state.legacyThreadMigration),
      ),
    ).pipe(
      Atom.withEquality(Equal.equals),
      Atom.withLabel(`environment-data:server:legacy-thread-migration:${environmentId}`),
    ),
  );
  const databaseStorage = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:server:database-storage",
    tag: WS_METHODS.serverGetDatabaseStorage,
    idleTtlMs: 0,
  });
  const reclaimDatabaseSpace = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:server:reclaim-database-space",
    tag: WS_METHODS.serverReclaimDatabaseSpace,
    concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
  });
  // Keyed by a JSON array of environment ids so one notice can list every machine.
  const databaseCompactionRecommendations = Atom.family((environmentIdsKey: string) => {
    const sources = (JSON.parse(environmentIdsKey) as EnvironmentId[]).map((environmentId) => ({
      environmentId,
      atom: databaseStorage({ environmentId, input: {} }),
    }));
    return Atom.make((get) =>
      sources
        .flatMap(({ environmentId, atom }) => {
          const result = get(atom);
          return result._tag === "Success" &&
            result.value !== null &&
            shouldRecommendDatabaseCompaction(result.value)
            ? [
                {
                  environmentId,
                  status: result.value,
                  /** This client can start the repair. Otherwise the user runs the command. */
                  reclaimable:
                    canReclaimDatabase(result.value) &&
                    get(reclaimDatabaseSpace.permissionAtom(environmentId)),
                },
              ]
            : [];
        })
        .sort((left, right) => right.status.reclaimableBytes - left.status.reclaimableBytes),
    ).pipe(
      Atom.withLabel(
        `environment-data:server:database-compaction-recommendations:${environmentIdsKey}`,
      ),
    );
  });
  const workflowsLive = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:server:workflows:live",
    // Asks for what changed after the first list; a server older than that sends whole lists.
    subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.workflowsSubscribe>) =>
      subscribe(WS_METHODS.workflowsSubscribe, { ...input, changes: true }).pipe(
        Stream.mapAccum(
          (): WorkflowRunsSnapshot | undefined => undefined,
          (snapshot, update) => {
            const next = applyWorkflowRunsUpdate(snapshot, update);
            return [next, [next]] as const;
          },
        ),
      ),
  });
  const liveWorkflowSnapshot = (environmentId: EnvironmentId) => {
    const live = workflowsLive({ environmentId, input: {} });
    return (get: Atom.AtomContext) => Option.getOrUndefined(AsyncResult.value(get(live)));
  };
  // Keyed by a JSON array of environment ids, like the compaction notice, to read them as one.
  const workflowsLiveAcross = Atom.family((environmentIdsKey: string) => {
    const sources = (JSON.parse(environmentIdsKey) as EnvironmentId[]).map((environmentId) => ({
      environmentId,
      atom: workflowsLive({ environmentId, input: {} }),
    }));
    return Atom.make((get) =>
      sources.map(({ environmentId, atom }) => ({ environmentId, result: get(atom) })),
    ).pipe(Atom.withLabel(`environment-data:server:workflows:live-across:${environmentIdsKey}`));
  });
  // One change of a run or file at a time per target, so a double click does not act twice.
  const workflowRunConcurrency = {
    mode: "singleFlight" as const,
    key: ({ environmentId, input }: { environmentId: EnvironmentId; input: { runId: string } }) =>
      JSON.stringify([environmentId, input.runId]),
  };
  const workflowDefinitionScheduler = createAtomCommandScheduler();
  const workflowDefinitionConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: EnvironmentId; input: { name: string } }) =>
      JSON.stringify([environmentId, input.name]),
  };
  const welcome = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeServerLifecycle>;
  }) => welcomeFamily(target.environmentId);
  const updateOutcome = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeServerLifecycle>;
  }) => updateOutcomeFamily(target.environmentId);
  const legacyThreadMigration = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeServerLifecycle>;
  }) => legacyThreadMigrationFamily(target.environmentId);
  const updateSettings = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:server:update-settings",
    tag: WS_METHODS.serverUpdateSettings,
    scheduler: configScheduler,
    concurrency: configConcurrency,
    execute: Effect.fnUntraced(function* (input) {
      const { sparseSettings } = yield* configSubscription;
      const requestSparse = input.sparseResult ?? (sparseSettings === true ? true : undefined);
      return yield* requestGuarded(
        WS_METHODS.serverUpdateSettings,
        requestSparse === true
          ? {
              ...input,
              sparseResult: true,
              settingsDefaultsDigest:
                input.settingsDefaultsDigest ?? SERVER_SETTINGS_DEFAULTS_DIGEST,
            }
          : input,
      );
    }),
  });

  // Read when an item's view opens: the live list holds only the newest runs of every subject.
  const workflowRunsAbout = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:server:workflows:about",
    tag: WS_METHODS.workflowsAbout,
  });
  // Runs are keyed by the item, not a project, so any machine's automations may have touched it.
  const workflowRunsAboutEverywhere = Atom.family(
    ({
      environmentIds,
      input,
    }: {
      readonly environmentIds: ReadonlyArray<EnvironmentId>;
      readonly input: WorkflowRunsAboutInput;
    }) =>
      Atom.make((get): ReadonlyArray<WorkflowRunAboutRow> =>
        environmentIds.flatMap((environmentId) => {
          const about = AsyncResult.getOrElse(
            get(workflowRunsAbout({ environmentId, input })),
            () => null,
          );
          if (about === null) return [];
          return allWorkflowRunNodes(groupWorkflowRuns([], about.runs, about.questions)).map(
            (node) => ({ environmentId, node }),
          );
        }),
      ).pipe(Atom.withLabel("environment-data:server:workflows:about-everywhere")),
  );

  const tokenmaxxing = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:server:tokenmaxxing",
    tag: WS_METHODS.serverTokenmaxxing,
  });
  const tokenmaxxingReporters = Atom.family(
    (hosts: readonly { environmentId: EnvironmentId; label: string; isConnected: boolean }[]) =>
      Atom.make((get) =>
        hosts.filter(
          (host) => host.isConnected && get(tokenmaxxing.permissionAtom(host.environmentId)),
        ),
      ),
  );

  return {
    tokenmaxxing,
    tokenmaxxingReporters,
    configValueAtom,
    configCacheReadAtom,
    skillMentionsAtom,
    runStorageCleanup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:run-storage-cleanup",
      tag: WS_METHODS.serverRunStorageCleanup,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    prepareTriage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:prepare-triage",
      tag: WS_METHODS.serverPrepareTriage,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    databaseStorage,
    databaseCompactionRecommendations,
    reclaimDatabaseSpace,
    storageCleanupReport: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:storage-cleanup-report",
      tag: WS_METHODS.serverGetStorageCleanupReport,
      idleTtlMs: 0,
    }),
    updateStateAtom,
    settingsValueAtom,
    hiddenThreadTagsAtom,
    hiddenThreadTagsUnreadAtom,
    threadGroupsEnabledAtom,
    usageModelFilterAtom,
    providersValueAtom,
    /** A thread's MCP servers and skills; `enabled` reads its overrides as of the last fetch. */
    toolsList: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:tools-list",
      tag: WS_METHODS.toolsList,
      refreshTrigger: ({ environmentId }) => toolsListInputs(environmentId),
    }),
    /** The environment's MCP servers, or a project's own, as the gateway sees them. */
    mcpGatewayServers: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:mcp-gateway-servers",
      tag: WS_METHODS.mcpGatewayServers,
      refreshTrigger: ({ environmentId, input }) =>
        input.projectId === undefined
          ? mcpGatewayInputs(environmentId)
          : projectMcpGatewayInputs(JSON.stringify([environmentId, input.projectId])),
    }),
    /**
     * Each server's icon by name, fetched once per environment and shared by every transcript row
     * that names the server, so no tool row carries one.
     */
    mcpServerIcons: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:mcp-server-icons",
      tag: WS_METHODS.mcpServerIcons,
      refreshTrigger: ({ environmentId }) => mcpServerIconInputs(environmentId),
    }),
    /** Servers the environment's agents load from their own configs. */
    agentMcpServers: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:agent-mcp-servers",
      tag: WS_METHODS.toolsAgentMcpServers,
    }),
    mcpGatewaySignInStart: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:mcp-gateway-sign-in-start",
      tag: WS_METHODS.mcpGatewaySignInStart,
    }),
    mcpGatewaySignInComplete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:mcp-gateway-sign-in-complete",
      tag: WS_METHODS.mcpGatewaySignInComplete,
      onSuccess: ({ environmentId }, registry) => bumpMcpGateway(registry, environmentId),
    }),
    mcpGatewaySignOut: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:mcp-gateway-sign-out",
      tag: WS_METHODS.mcpGatewaySignOut,
      onSuccess: ({ environmentId }, registry) => bumpMcpGateway(registry, environmentId),
    }),
    providerAuthState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:provider:auth-state",
      tag: WS_METHODS.providerAuthSubscribe,
      idleTtlMs: 0,
    }),
    startProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-start",
      tag: WS_METHODS.providerAuthStart,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
      },
    }),
    respondProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-respond",
      tag: WS_METHODS.providerAuthRespond,
    }),
    completeProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-complete",
      tag: WS_METHODS.providerAuthComplete,
    }),
    chatGptReconnectProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:chatgpt:reconnect-profile",
      tag: WS_METHODS.chatGptReconnectProfile,
    }),
    chatGptImportProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:chatgpt:import-profile",
      tag: WS_METHODS.chatGptImportProfile,
    }),
    chatGptHandoffState: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:chatgpt:handoff",
      sensitiveInput: true,
      // OAuth must not be replayed when the connection recovers.
      subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.chatGptHandoffSubscribe>) =>
        runStream(WS_METHODS.chatGptHandoffSubscribe, input),
      idleTtlMs: 0,
    }),
    cancelProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-cancel",
      tag: WS_METHODS.providerAuthCancel,
    }),
    removeProviderAuthMethod: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-remove-method",
      tag: WS_METHODS.providerAuthRemoveMethod,
    }),
    logoutProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-logout",
      tag: WS_METHODS.providerAuthLogout,
    }),
    providerInstallState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:provider:install-state",
      tag: WS_METHODS.providerInstallSubscribe,
      idleTtlMs: 0,
      restartTrigger: ({ environmentId, input }) =>
        providerInstallerAtom(JSON.stringify([environmentId, input.instanceId])),
    }),
    startProviderInstall: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:install-start",
      tag: WS_METHODS.providerInstallStart,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
      },
    }),
    cancelProviderInstall: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:install-cancel",
      tag: WS_METHODS.providerInstallCancel,
    }),
    removeProviderInstallation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:install-remove",
      tag: WS_METHODS.providerInstallRemove,
    }),
    // Short-lived so opening a mode picker shows a setting changed a moment ago.
    providerRuntimeModeLimits: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:provider-runtime-mode-limits",
      tag: WS_METHODS.serverGetProviderRuntimeModeLimits,
      staleTimeMs: 5_000,
    }),
    traceDiagnostics: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:trace-diagnostics",
      tag: WS_METHODS.serverGetTraceDiagnostics,
    }),
    npmRelease: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:npm-release",
      tag: WS_METHODS.serverGetNpmRelease,
      staleTimeMs: 60_000,
      refreshIntervalMs: 5 * 60_000,
    }),
    processDiagnostics: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:process-diagnostics",
      tag: WS_METHODS.serverGetProcessDiagnostics,
    }),
    sessionImportList: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sessionImport:list",
      tag: WS_METHODS.sessionImportList,
    }),
    sessionImportImport: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sessionImport:import",
      tag: WS_METHODS.sessionImportImport,
    }),
    aiMemoryList: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:aiMemory:list",
      tag: WS_METHODS.aiMemoryList,
    }),
    aiMemoryRead: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:aiMemory:read",
      tag: WS_METHODS.aiMemoryRead,
    }),
    aiMemoryWrite: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:aiMemory:write",
      tag: WS_METHODS.aiMemoryWrite,
    }),
    aiMemoryDelete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:aiMemory:delete",
      tag: WS_METHODS.aiMemoryDelete,
    }),
    scanHostDevCaches: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scan-host-dev-caches",
      tag: WS_METHODS.serverScanHostDevCaches,
    }),
    cleanHostDevCaches: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:clean-host-dev-caches",
      tag: WS_METHODS.serverCleanHostDevCaches,
    }),
    scanBuildArtifacts: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scan-build-artifacts",
      tag: WS_METHODS.serverScanBuildArtifacts,
    }),
    cleanBuildArtifacts: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:clean-build-artifacts",
      tag: WS_METHODS.serverCleanBuildArtifacts,
    }),
    runDoctor: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:doctor:run",
      tag: WS_METHODS.doctorRun,
    }),
    applyDoctorFix: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:doctor:apply-fix",
      tag: WS_METHODS.doctorApplyFix,
    }),
    storageAnalysis: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:watch-storage-analysis",
      tag: WS_METHODS.serverWatchStorageAnalysis,
      idleTtlMs: 0,
    }),
    startStorageAnalysis: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:start-storage-analysis",
      tag: WS_METHODS.serverStartStorageAnalysis,
    }),
    cancelStorageAnalysis: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:cancel-storage-analysis",
      tag: WS_METHODS.serverCancelStorageAnalysis,
    }),
    clearStorageAnalysis: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:clear-storage-analysis",
      tag: WS_METHODS.serverClearStorageAnalysis,
    }),
    analyzeStorage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:analyze-storage",
      tag: WS_METHODS.serverAnalyzeStorage,
    }),
    listeningPorts: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:listening-ports",
      tag: WS_METHODS.portsList,
      idleTtlMs: 0,
      staleTimeMs: 2_000,
      refreshIntervalMs: 5_000,
    }),
    killPort: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:kill-port",
      tag: WS_METHODS.portsKill,
    }),
    manageStorage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:manage-storage",
      tag: WS_METHODS.serverManageStorage,
    }),
    migrationStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:migration-status",
      tag: WS_METHODS.serverGetMigrationStatus,
      staleTimeMs: 5_000,
    }),
    migrateTrack: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:migrate-track",
      tag: WS_METHODS.serverMigrateTrack,
    }),
    installAndMigrate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:install-and-migrate",
      tag: WS_METHODS.serverMigrateTrack,
      execute: (input) => migrateConnectedHost(input),
    }),
    moveDataDirectory: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:move-data-directory",
      tag: WS_METHODS.serverMoveDataDirectory,
    }),
    installLinuxDesktopLauncher: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:install-linux-desktop-launcher",
      tag: WS_METHODS.serverInstallLinuxDesktopLauncher,
    }),
    installHeadlessRuntime: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:install-headless-runtime",
      tag: WS_METHODS.serverInstallHeadlessRuntime,
    }),
    configureShellProgress: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:configure-shell-progress",
      tag: WS_METHODS.serverConfigureShellProgress,
    }),
    progressTasks: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:progress-tasks",
      idleTtlMs: 0,
      staleTimeMs: 1_500,
      refreshIntervalMs: 2_000,
      execute: (input: EnvironmentRpcInput<typeof WS_METHODS.serverListProgressTasks>) =>
        request(WS_METHODS.serverListProgressTasks, input).pipe(Effect.timeout("4 seconds")),
    }),
    setupSony: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:setup-sony",
      tag: WS_METHODS.serverSetupSony,
    }),
    controlSony: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:control-sony",
      tag: WS_METHODS.serverControlSony,
    }),
    dismissProgressTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:dismiss-progress-task",
      tag: WS_METHODS.serverDismissProgressTask,
    }),
    hostResources: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:host-resources",
      idleTtlMs: 0,
      staleTimeMs: 5_000,
      execute: (input: EnvironmentRpcInput<typeof WS_METHODS.serverGetHostResources>) =>
        request(WS_METHODS.serverGetHostResources, input).pipe(Effect.timeout("5 seconds")),
    }),
    /** Instantaneous snapshot refreshed while a thread's details card shows machine load. */
    liveHostResources: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:live-host-resources",
      idleTtlMs: 0,
      staleTimeMs: 1_000,
      refreshIntervalMs: ({ input }) => input.refreshIntervalMs ?? 15_000,
      execute: (
        input: EnvironmentRpcInput<typeof WS_METHODS.serverGetHostResources> & {
          readonly refreshIntervalMs?: number;
        },
      ) => {
        const { refreshIntervalMs: _refreshIntervalMs, ...rpcInput } = input;
        return request(WS_METHODS.serverGetHostResources, rpcInput).pipe(
          Effect.timeout("5 seconds"),
        );
      },
    }),
    /** High-frequency btop-grade snapshot while the System Performance screen is actively open. */
    liveSystemMonitor: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:live-system-monitor",
      idleTtlMs: 0,
      staleTimeMs: 1_000,
      refreshIntervalMs: ({ input }) => input.refreshIntervalMs ?? 2_000,
      execute: (
        input: EnvironmentRpcInput<typeof WS_METHODS.serverGetHostResources> & {
          readonly refreshIntervalMs?: number;
        },
      ) => {
        const { refreshIntervalMs: _refreshIntervalMs, ...rpcInput } = input;
        return request(WS_METHODS.serverGetHostResources, {
          ...rpcInput,
          includeGpu: true,
          detailed: true,
        }).pipe(Effect.timeout("5 seconds"));
      },
    }),
    processResourceHistory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:process-resource-history",
      tag: WS_METHODS.serverGetProcessResourceHistory,
      staleTimeMs: 5_000,
      refreshIntervalMs: 5_000,
      idleTtlMs: 0,
      execute: (input, _emit, previous) => {
        const sinceTimestamp = diagnosticsHistorySinceTimestamp(previous, input);
        return request(
          WS_METHODS.serverGetProcessResourceHistory,
          sinceTimestamp === undefined ? input : { ...input, sinceTimestamp },
        ).pipe(
          Effect.flatMap((incoming) => {
            if (incoming.incremental !== true) {
              return Effect.succeed(incoming);
            }
            const merged = mergeIncrementalDiagnosticsBuckets(previous, incoming);
            return merged !== null
              ? Effect.succeed({ ...incoming, buckets: merged, incremental: false })
              : request(WS_METHODS.serverGetProcessResourceHistory, input);
          }),
        );
      },
    }),
    scheduledTaskWebhookDeliveries: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:scheduled-task:webhook-deliveries",
      tag: WS_METHODS.scheduledTasksListWebhookDeliveries,
    }),
    scheduledTaskWebhookDelivery: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:scheduled-task:webhook-delivery",
      tag: WS_METHODS.scheduledTasksGetWebhookDelivery,
    }),
    workflowsLive,
    workflowsLiveAcross,
    workflowRun: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:workflows:run",
      tag: WS_METHODS.workflowsGet,
      refreshTrigger: ({ environmentId, input }) => {
        const snapshot = liveWorkflowSnapshot(environmentId);
        return Atom.make((get) => workflowRunRefreshKey(snapshot(get), input.runId));
      },
      isFinal: (detail) => detail.run.endedAt !== null,
    }),
    workflowRunsAbout,
    workflowRunsAboutEverywhere,
    // Read again whenever the server loads the files or finds them wrong, which `revision` says.
    workflowDefinition: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:workflows:definition",
      tag: WS_METHODS.workflowsGetDefinition,
      refreshTrigger: ({ environmentId }) => {
        const snapshot = liveWorkflowSnapshot(environmentId);
        return Atom.make((get) => snapshot(get)?.definition?.revision);
      },
    }),
    swarmLive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:swarm:live",
      tag: WS_METHODS.swarmSubscribe,
    }),
    controlSwarm: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:swarm:control",
      tag: WS_METHODS.swarmControl,
    }),
    scheduledTasksLive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:scheduled-tasks:live",
      tag: WS_METHODS.scheduledTasksSubscribe,
    }),
    homeWidgetsLive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:home-widgets:live",
      tag: WS_METHODS.homeWidgetsSubscribe,
    }),
    // A cold transcript scan is measured in seconds, so persist settled daily summaries
    // locally and keep results warm across window switches and revisits. Automatic reads
    // allow the server to reuse a recent superset scan; explicit Refresh forces a fresh scan.
    usageSummary: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:usage-summary",
      persistence: usageSummaryPersistence,
      staleTimeMs: USAGE_STALE_TIME_MS,
      idleTtlMs: USAGE_IDLE_TTL_MS,
      refreshTrigger: ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
        usageScanSettingsAtom(environmentId),
      execute: Effect.fn("serverEnvironment.usageSummary")(function* (
        input: UsageSummaryInput,
        emit: (value: UsageSummary) => Effect.Effect<void>,
        previous: Option.Option<UsageSummary>,
      ) {
        const { target } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const hold = usageRefreshes
          .get(yield* AtomRegistry.AtomRegistry)
          ?.get(usageRefreshKey(target.environmentId, input));
        const forced = hold === undefined ? false : yield* Deferred.await(hold.ready);
        const { maxStaleMs: requestedMaxStaleMs, ...baseInput } = input;
        const readBaseInput: UsageSummaryInput = forced
          ? baseInput
          : { ...baseInput, maxStaleMs: requestedMaxStaleMs ?? USAGE_MAX_STALE_MS };
        const followUpBaseInput: UsageSummaryInput = forced
          ? { ...baseInput, awaitRefresh: true }
          : {
              ...baseInput,
              awaitRefresh: true,
              maxStaleMs: requestedMaxStaleMs ?? USAGE_MAX_STALE_MS,
            };
        const settled = (summary: UsageSummary) =>
          !summary.sources.some((source) => source.refreshing === true);
        let base: UsageSummary | null = Option.getOrNull(previous);
        if (base === null && !forced) {
          const provisional = yield* request(WS_METHODS.serverGetUsageSummary, {
            ...input,
            provisional: true,
          }).pipe(Effect.option);
          if (Option.isSome(provisional)) {
            if (settled(provisional.value)) return provisional.value;
            yield* emit(provisional.value);
            base = provisional.value;
          }
        }
        const readInput: UsageSummaryInput =
          readBaseInput.ifRevision !== undefined || base?.revision === undefined
            ? readBaseInput
            : { ...readBaseInput, ifRevision: base.revision };
        const summary = hydrateUsageSummary(
          yield* request(WS_METHODS.serverGetUsageSummary, readInput),
          base,
        );
        if (settled(summary)) return summary;
        yield* emit(summary);
        const refreshInput: UsageSummaryInput =
          followUpBaseInput.ifRevision !== undefined || summary.revision === undefined
            ? followUpBaseInput
            : { ...followUpBaseInput, ifRevision: summary.revision };
        return yield* request(WS_METHODS.serverGetUsageSummary, refreshInput).pipe(
          Effect.map((reply) => hydrateUsageSummary(reply, summary)),
          Effect.catch((error) =>
            Effect.logWarning("Could not refresh slow usage sources.").pipe(
              Effect.annotateLogs({ ...safeErrorLogAttributes(error) }),
              Effect.as(summary),
            ),
          ),
        );
      }),
    }),
    /** A finished year, so a saved answer is never read again. */
    wrappedHistory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:wrapped-history",
      tag: WS_METHODS.serverGetWrappedHistory,
      persistence: persistQuery(WrappedHistory),
      execute: (input, _emit, saved) => {
        const complete = Option.filter(
          saved,
          ({ fromThreads, namesRetired, countsPaths, spend }) =>
            fromThreads !== 1 &&
            namesRetired === 1 &&
            countsPaths === 1 &&
            spend?.byDay !== undefined &&
            spend.items.every(({ d }) => d !== undefined),
        );
        return Option.isSome(complete) && complete.value.spend?.byQuarterHour !== undefined
          ? Effect.succeed(complete.value)
          : request(WS_METHODS.serverGetWrappedHistory, input).pipe(
              // A server that cannot load prices now answers without spend. A year that only lacks
              // quarter hours has nothing else to gain from that answer.
              Effect.map((history) =>
                history.spend === undefined ? Option.getOrElse(complete, () => history) : history,
              ),
              Effect.catchCauseIf(
                (cause) => isUnknownRequestTag(cause),
                (cause) => {
                  const rebuilt = readWrappedThreadHistory().pipe(
                    Effect.mapError((error) =>
                      isEnvironmentRpcUnavailable(error)
                        ? error
                        : new WrappedReadError({ cause: error }),
                    ),
                    Effect.filterOrElse(
                      (history) => history !== null,
                      () => Effect.failCause(cause),
                    ),
                  );
                  if (Option.isNone(saved)) return rebuilt;
                  const old = saved.value;
                  if (old.fromThreads !== 1 || old.namesRetired === 1) return Effect.succeed(old);
                  // Threads that cannot be read now may have been when this year was saved.
                  return rebuilt.pipe(
                    Effect.map((history) => (history.namesRetired === 1 ? history : old)),
                    Effect.catchCause(() => Effect.succeed(old)),
                  );
                },
              ),
              Effect.timeoutOrElse({
                duration: "2 minutes",
                orElse: () => Effect.fail(new WrappedReadError({ cause: "Timed out." })),
              }),
            );
      },
    }),
    resourceTelemetry: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:resource-telemetry",
      tag: WS_METHODS.subscribeResourceTelemetry,
      idleTtlMs: 0,
    }),
    resourceTelemetryHistory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:resource-telemetry-history",
      tag: WS_METHODS.serverGetResourceTelemetryHistory,
      staleTimeMs: 5_000,
      refreshIntervalMs: 5_000,
      idleTtlMs: 0,
      execute: (input, _emit, previous) => {
        const sinceTimestamp = diagnosticsHistorySinceTimestamp(previous, input);
        return request(
          WS_METHODS.serverGetResourceTelemetryHistory,
          sinceTimestamp === undefined ? input : { ...input, sinceTimestamp },
        ).pipe(
          Effect.flatMap((incoming) => {
            if (incoming.incremental !== true) {
              return Effect.succeed(incoming);
            }
            const merged = mergeIncrementalDiagnosticsBuckets(previous, incoming);
            return merged !== null
              ? Effect.succeed({ ...incoming, buckets: merged, incremental: false })
              : request(WS_METHODS.serverGetResourceTelemetryHistory, input);
          }),
        );
      },
    }),
    searchAcpRegistry: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:acp-registry:search",
      tag: WS_METHODS.serverSearchAcpRegistry,
      // Reopening Add provider reuses recent results. Submitting the same search asks the
      // server again, which reuses a Registry index fetched in the last five minutes.
      staleTimeMs: 5 * 60_000,
    }),
    configProjection,
    welcome,
    updateOutcome,
    legacyThreadMigration,
    consumeResetCredit: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:consume-reset-credit",
      tag: WS_METHODS.providerConsumeResetCredit,
      concurrency: {
        mode: "singleFlight",
        // Both ids are free-form strings; a delimiter could collide.
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
      },
    }),
    refreshProviders: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:refresh-providers",
      tag: WS_METHODS.serverRefreshProviders,
      // Untraced: the RPC command wrapper and `EnvironmentServers.recordProviderRefresh` own the spans.
      execute: Effect.fnUntraced(function* (input, registry, environmentId) {
        const { instanceId, cwd } = input;
        // A changed catalog can still wait for its group, and then its lists would not be asked for.
        publishWaitingUpdates();
        const currentConfig: ServerConfig | null = registry.get(configValueAtom(environmentId));
        const provider =
          instanceId === undefined || cwd === undefined
            ? undefined
            : currentConfig?.providers.find((candidate) => candidate.instanceId === instanceId);
        // The runtime provides the service; the command's execute cannot require it.
        const servers = yield* Effect.serviceOption(EnvironmentServers.EnvironmentServers);
        const subscription: EnvironmentServers.ServerConfigSubscriptionOptions = Option.match(
          servers,
          {
            onNone: () => ({}),
            onSome: (service) => service.subscription,
          },
        );
        const startedToken = Option.isSome(servers)
          ? yield* servers.value.registrationToken(environmentId)
          : undefined;
        const result = yield* requestGuarded(WS_METHODS.serverRefreshProviders, {
          ...input,
          workspaceSnapshotsOnDemand: true,
          ...(subscription.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
          ...(subscription.providerCatalogsOnDemand === true
            ? { providerCatalogsOnDemand: true }
            : {}),
          // A caller that reads the reply can ask for the providers.
          omitProviders: input.omitProviders ?? options.omitRefreshedProviders === true,
          // The held lists are stale or missing, so the cwd snapshot brings the current ones.
          ...(provider?.catalogDigest !== undefined &&
          provider.loadedCatalogDigest !== provider.catalogDigest
            ? { machineCatalog: true }
            : {}),
        });
        if (instanceId !== undefined && cwd !== undefined && Option.isSome(servers)) {
          yield* servers.value.recordProviderRefresh(environmentId, {
            instanceId,
            cwd,
            fresh: input.fresh === true,
            providers: result.providers,
            startedProvider: provider,
            ...(startedToken === undefined ? {} : { registrationToken: startedToken }),
          });
        }
        return result;
      }),
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([
            environmentId,
            input.instanceId ?? null,
            input.cwd ?? null,
            input.fresh ?? false,
            input.refreshModels ?? false,
            input.modelCatalogOnly ?? false,
            input.limitsOnly ?? false,
            input.omitProviders ?? options.omitRefreshedProviders === true,
          ]),
      },
    }),
    updateProvider: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:update-provider",
      tag: WS_METHODS.serverUpdateProvider,
    }),
    updateServer,
    stageServerUpdate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:stage-update",
      tag: WS_METHODS.serverUpdateServer,
    }),
    upsertKeybinding: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:upsert-keybinding",
      tag: WS_METHODS.serverUpsertKeybinding,
      scheduler: configScheduler,
      concurrency: configConcurrency,
      execute: Effect.fnUntraced(function* (input) {
        const requestOverridesOnly =
          input.overridesOnly ?? ((yield* requestsKeybindingsOverridesOnly) ? true : undefined);
        return yield* requestGuarded(
          WS_METHODS.serverUpsertKeybinding,
          requestOverridesOnly === true
            ? {
                ...input,
                overridesOnly: true,
                keybindingsDefaultsDigest:
                  input.keybindingsDefaultsDigest ?? KEYBINDINGS_DEFAULTS_DIGEST,
              }
            : input,
        ).pipe(
          Effect.map((result) =>
            result.overridesOnly === true
              ? {
                  keybindings: mergeWithDefaultKeybindings(result.keybindings),
                  issues: result.issues,
                }
              : result,
          ),
        );
      }),
    }),
    removeKeybinding: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:remove-keybinding",
      tag: WS_METHODS.serverRemoveKeybinding,
      scheduler: configScheduler,
      concurrency: configConcurrency,
      execute: Effect.fnUntraced(function* (input) {
        const requestOverridesOnly =
          input.overridesOnly ?? ((yield* requestsKeybindingsOverridesOnly) ? true : undefined);
        return yield* requestGuarded(
          WS_METHODS.serverRemoveKeybinding,
          requestOverridesOnly === true
            ? {
                ...input,
                overridesOnly: true,
                keybindingsDefaultsDigest:
                  input.keybindingsDefaultsDigest ?? KEYBINDINGS_DEFAULTS_DIGEST,
              }
            : input,
        ).pipe(
          Effect.map((result) =>
            result.overridesOnly === true
              ? {
                  keybindings: mergeWithDefaultKeybindings(result.keybindings),
                  issues: result.issues,
                }
              : result,
          ),
        );
      }),
    }),
    updateSettings,
    mutateProviderInstance: updateSettings,
    prepareAcpRegistryAgent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:prepare",
      tag: WS_METHODS.serverPrepareAcpRegistryAgent,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.agentId}`,
      },
    }),
    uninstallAcpRegistryManagedBinary: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:uninstall-managed-binary",
      tag: WS_METHODS.serverUninstallAcpRegistryManagedBinary,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.agentId}`,
      },
    }),
    acceptAcpRegistryUrlAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:accept-url-auth",
      tag: WS_METHODS.serverAcceptAcpRegistryUrlAuth,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.elicitationId}`,
      },
    }),
    listAcpRegistrySessions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:list-sessions",
      tag: WS_METHODS.serverListAcpRegistrySessions,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.cursor ?? "first"}`,
      },
    }),
    importAcpRegistrySession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:import-session",
      tag: WS_METHODS.serverImportAcpRegistrySession,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.sessionId}`,
      },
    }),
    deleteAcpRegistrySession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:delete-session",
      tag: WS_METHODS.serverDeleteAcpRegistrySession,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.sessionId}`,
      },
    }),
    listAcpRegistryProviders: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:list-providers",
      tag: WS_METHODS.serverListAcpRegistryProviders,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}`,
      },
    }),
    setAcpRegistryProvider: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:set-provider",
      tag: WS_METHODS.serverSetAcpRegistryProvider,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.providerId}`,
      },
    }),
    disableAcpRegistryProvider: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:disable-provider",
      tag: WS_METHODS.serverDisableAcpRegistryProvider,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.providerId}`,
      },
    }),
    logoutAcpRegistry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:logout",
      tag: WS_METHODS.serverLogoutAcpRegistry,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.instanceId}`,
      },
    }),
    signalProcess: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:signal-process",
      tag: WS_METHODS.serverSignalProcess,
    }),
    upsertScheduledTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:upsert",
      tag: WS_METHODS.scheduledTasksUpsert,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    setScheduledTaskEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:set-enabled",
      tag: WS_METHODS.scheduledTasksSetEnabled,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    applyHomeWidgetEdits: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:home-widget:apply-edits",
      tag: WS_METHODS.homeWidgetsApplyEdits,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    deleteHomeWidget: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:home-widget:delete",
      tag: WS_METHODS.homeWidgetsDelete,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    deleteScheduledTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:delete",
      tag: WS_METHODS.scheduledTasksDelete,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    // Deliberately not on the config lane: run-now blocks until the run is
    // dispatched, and a slow run must not stall settings/keybinding/provider
    // mutations (or other scheduled-task edits) queued behind it.
    runScheduledTaskNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:run-now",
      tag: WS_METHODS.scheduledTasksRunNow,
    }),
    rotateScheduledTaskWebhookToken: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:rotate-webhook-token",
      tag: WS_METHODS.scheduledTasksRotateWebhookToken,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    answerWorkflowQuestion: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:workflows:answer",
      tag: WS_METHODS.workflowsAnswer,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.runId, input.name]),
      },
    }),
    resumeWorkflowRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:workflows:resume",
      tag: WS_METHODS.workflowsResume,
      concurrency: workflowRunConcurrency,
    }),
    cancelWorkflowRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:workflows:cancel",
      tag: WS_METHODS.workflowsCancel,
      concurrency: workflowRunConcurrency,
    }),
    // Saves and deletes of one file go one after another: each carries its own text.
    saveWorkflowDefinition: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:workflows:save-definition",
      tag: WS_METHODS.workflowsSaveDefinition,
      scheduler: workflowDefinitionScheduler,
      concurrency: workflowDefinitionConcurrency,
    }),
    deleteWorkflowDefinition: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:workflows:delete-definition",
      tag: WS_METHODS.workflowsDeleteDefinition,
      scheduler: workflowDefinitionScheduler,
      concurrency: workflowDefinitionConcurrency,
    }),
    createGuestShare: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:guest-share:create",
      tag: WS_METHODS.guestShareCreate,
    }),
    // The host leaves out expired links by its own clock, so an open list only has to ask again.
    guestShares: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:guest-share:list",
      tag: WS_METHODS.guestShareList,
      staleTimeMs: 0,
      idleTtlMs: 0,
      refreshIntervalMs: 30_000,
    }),
    // Off the config lane: answering a card must not queue behind settings
    // edits. One answer per card at a time.
    answerSecretRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:secrets:answer-request",
      tag: WS_METHODS.secretsAnswerRequest,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.turnItemId]),
      },
    }),
    storePastedSecret: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:secrets:store-pasted",
      tag: WS_METHODS.secretsStorePasted,
    }),
    answerFeedbackRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:agent-feedback:answer-request",
      tag: WS_METHODS.agentFeedbackAnswerRequest,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.turnItemId]),
      },
    }),
    /**
     * Runs one manual Refresh of a Usage query. Its reads wait until `run` calls `ready`, then
     * skip provisional and reused scans when `ready(true)` until `run` ends. A Refresh of a held
     * query joins it.
     */
    async holdUsageSummary(
      registry: AtomRegistry.AtomRegistry,
      target: { readonly environmentId: EnvironmentId; readonly input: UsageSummaryInput },
      run: (ready: (forced: boolean) => void) => Promise<void>,
    ): Promise<void> {
      let holds = usageRefreshes.get(registry);
      if (holds === undefined) {
        holds = new Map();
        usageRefreshes.set(registry, holds);
      }
      const key = usageRefreshKey(target.environmentId, target.input);
      const existing = holds.get(key);
      if (existing !== undefined) return existing.done;
      const ready = Deferred.makeUnsafe<boolean>();
      let resolveDone = () => {};
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const hold = { ready, done };
      holds.set(key, hold);
      try {
        await run((forced) => {
          Deferred.doneUnsafe(ready, Exit.succeed(forced));
        });
      } finally {
        if (holds.get(key) === hold) holds.delete(key);
        Deferred.doneUnsafe(ready, Exit.succeed(false));
        resolveDone();
      }
    },
    refreshUsageRates: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:refresh-usage-rates",
      tag: WS_METHODS.serverRefreshUsageRates,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
    }),
    checkOtlpEndpoint: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:check-otlp-endpoint",
      tag: WS_METHODS.serverCheckOtlpEndpoint,
    }),
    setTelemetryTier: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:set-telemetry-tier",
      tag: WS_METHODS.serverSetTelemetryTier,
    }),
    reportClientError: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:report-client-error",
      tag: WS_METHODS.serverReportClientError,
    }),
    checkSecretSource: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:check-secret-source",
      tag: WS_METHODS.serverCheckSecretSource,
    }),
    listTextGeneratorModels: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:list-text-generator-models",
      tag: WS_METHODS.serverListTextGeneratorModels,
    }),
    retryResourceTelemetry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:retry-resource-telemetry",
      tag: WS_METHODS.serverRetryResourceTelemetry,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
    }),
  };
}
