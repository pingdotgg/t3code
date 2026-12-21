import {
  errorI18nMessage,
  type MarkedText,
  markedTextEnglish,
  resolveMarkedText,
  thrownErrorMessage,
  withI18nMessage,
} from "../errors/translatable.ts";
import {
  type DesktopUpdateChannel,
  type EnvironmentId,
  type ProjectId,
  type ProviderInstanceId,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerFeatureFlags,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerLifecycleReadyPayload,
  type ServerLifecycleWelcomePayload,
  type ServerLifecycleStreamReadyEvent,
  type ServerProviderWorkspaceSnapshot,
  ServerSelfUpdateError,
  type ServerSelfUpdateOutcome,
  applyWorkflowRunsUpdate,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateResult,
  type SpotlightExclusionStatus,
  type WorkItemSummary,
  resolveProviderInstanceEnabled,
  shouldRecommendDatabaseCompaction,
  USAGE_CONTRACT_VERSION,
  UsageSummary,
  type UsageSummaryInput,
  type WorkflowRunsAboutInput,
  type WorkflowRunsSnapshot,
  WS_METHODS,
} from "@t3tools/contracts";
import {
  KEYBINDINGS_DEFAULTS_DIGEST,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { invalidateVcsRefs } from "./vcsRefInvalidation.ts";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
  createRuntimeCommand,
} from "./runtime.ts";
import type { ConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import { runCachePersistence } from "./cachePersistence.ts";
import { persistQuery, type QueryPersistence } from "./queryPersistence.ts";
import { sameData } from "./sameData.ts";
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
  subscribeDaxiangApproval,
  subscribeMeituanOidc,
  subscribeDynamicWithSession,
  type EnvironmentRpcInput,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { followStreamInEnvironment } from "./runtime.ts";
import {
  applyServerConfigProjection,
  reuseUnchanged,
  type ServerConfigProjection,
  withoutEnvironmentThemes,
} from "./serverConfigProjection.ts";
import { mSource, msg, select, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { bumpMcpGatewayRevision, mcpGatewayRevision } from "./mcpGatewayRevision.ts";

export type { ServerConfigProjection } from "./serverConfigProjection.ts";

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

export type SpotlightExclusionControlState =
  | { readonly mode: "error"; readonly error: string }
  | {
      readonly mode: "loading";
      readonly checked: false;
      readonly disabled: true;
    }
  | {
      readonly mode: "unavailable";
      readonly status: SpotlightExclusionStatus;
      readonly checked: false;
      readonly disabled: true;
    }
  | {
      readonly mode: "inherited";
      readonly status: SpotlightExclusionStatus & { readonly excludedByParent: string };
      readonly checked: true;
      readonly disabled: true;
    }
  | {
      readonly mode: "ready";
      readonly status: SpotlightExclusionStatus;
      readonly checked: boolean;
      readonly disabled: boolean;
    };

export function resolveSpotlightExclusionControlState<Token>(input: {
  readonly environmentId: EnvironmentId;
  readonly queryData: SpotlightExclusionStatus | null;
  readonly queryError: string | null;
  readonly queryToken: Token;
  readonly confirmed: {
    readonly environmentId: EnvironmentId;
    readonly baseToken: Token;
    readonly status: SpotlightExclusionStatus;
  } | null;
  readonly saving: boolean;
  readonly canWrite: boolean;
}): SpotlightExclusionControlState {
  const status =
    input.confirmed !== null &&
    input.confirmed.environmentId === input.environmentId &&
    input.confirmed.baseToken === input.queryToken
      ? input.confirmed.status
      : input.queryData;
  if (status === null) {
    if (input.queryError !== null) {
      return { mode: "error", error: input.queryError };
    }
    return { mode: "loading", checked: false, disabled: true };
  }
  if (!status.available) {
    return { mode: "unavailable", status, checked: false, disabled: true };
  }
  if (!status.excluded && status.excludedByParent !== null) {
    return {
      mode: "inherited",
      status: { ...status, excludedByParent: status.excludedByParent },
      checked: true,
      disabled: true,
    };
  }
  return {
    mode: "ready",
    status,
    checked: status.excluded || status.excludedByParent !== null,
    disabled: input.saving || !input.canWrite,
  };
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

export class ServerUpdateResumeTimeoutError extends Schema.TaggedError<
  ServerUpdateResumeTimeoutError,
  { readonly brand: unique symbol }
>()("ServerUpdateResumeTimeoutError", {
  environmentId: Schema.String,
  targetVersion: Schema.String,
}) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Could not confirm that the server resumed on t3@${{ version: this.targetVersion }}. Reconnect to check the update outcome.`,
    ];
  }
}

export class ServerUpdateProgressIncompleteError extends Schema.TaggedError<
  ServerUpdateProgressIncompleteError,
  { readonly brand: unique symbol }
>()("ServerUpdateProgressIncompleteError", {
  targetVersion: Schema.String,
}) {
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

export class ServerUpdateTerminalError extends Schema.TaggedError<
  ServerUpdateTerminalError,
  { readonly brand: unique symbol }
>()("ServerUpdateTerminalError", {
  targetVersion: Schema.String,
  status: Schema.Literals(["committed", "rolled-back", "failed"]),
  reason: Schema.optional(Schema.String),
}) {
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
      Effect.sleep(input.interval ?? Duration.seconds(1)).pipe(
        Effect.andThen(input.retryNow.pipe(EnvironmentSupervisor.asAutomaticRetry)),
      ),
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
  return msg`This ${select(
    { build: mismatch.buildChannel },
    {
      nightly: "Nightly",
      other: "Stable",
    },
  )} build can't update from the ${select(
    { saved: mismatch.savedChannel },
    {
      nightly: "Nightly",
      other: "Stable",
    },
  )} track on its own. Switch the update track back to ${select(
    { build: mismatch.buildChannel },
    {
      nightly: "Nightly",
      other: "Stable",
    },
  )}, or use Review beside Update track to retry the switch to ${select(
    { saved: mismatch.savedChannel },
    {
      nightly: "Nightly",
      other: "Stable",
    },
  )}.`;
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

const cachedConfigSnapshotEvent = (config: ServerConfig): ServerConfigStreamEvent => ({
  version: 1,
  type: "snapshot",
  config,
});

export interface ServerConfigSubscriptionOptions {
  readonly omitKeybindings?: boolean;
  readonly keybindingsOverridesOnly?: boolean;
  readonly sparseSettings?: boolean;
  readonly environmentThemes?: boolean | ((target: ConnectionTarget) => boolean);
  readonly usageLimitSources?: boolean;
  readonly hostPressure?: boolean;
  readonly usageLimitsCommand?: boolean;
  readonly providerCatalogsOnDemand?: boolean;
  readonly providerCatalogDigests?: boolean;
  readonly providerStatusDeltas?: boolean;
  readonly modelCapabilityProfiles?: boolean;
}

type ServerProviderEntry = ServerConfig["providers"][number];

/** Machine slash commands and skills a cwd snapshot reply carried, with the digest they belong to. */
export interface FetchedMachineCatalog {
  readonly instanceId: ProviderInstanceId;
  readonly digest: string;
  readonly slashCommands: ServerProviderEntry["slashCommands"];
  readonly skills: ServerProviderEntry["skills"];
}

function withFetchedMachineCatalogs(
  projection: ServerConfigProjection,
  catalogs: ReadonlyArray<FetchedMachineCatalog>,
): ServerConfigProjection {
  let changed = false;
  const providers = projection.config.providers.map((provider) => {
    const catalog = catalogs.find((entry) => entry.instanceId === provider.instanceId);
    // Only the lists of the live catalog apply. A reply for an older one is dropped, and a
    // reply that lands before the config names its digest applies when the config does.
    if (
      catalog === undefined ||
      catalog.digest !== provider.catalogDigest ||
      provider.loadedCatalogDigest === catalog.digest
    ) {
      return provider;
    }
    changed = true;
    return {
      ...provider,
      slashCommands: catalog.slashCommands,
      skills: catalog.skills,
      loadedCatalogDigest: catalog.digest,
    };
  });
  return changed ? { ...projection, config: { ...projection.config, providers } } : projection;
}

// Configs are JSON-shaped. Missing and undefined object fields persist identically.
// `ignoreCheckStamps` treats `checkedAt` fields as equal.
function sameCacheValue(previous: unknown, next: unknown, ignoreCheckStamps = false): boolean {
  if (previous === next) return true;
  if (
    previous === null ||
    next === null ||
    typeof previous !== "object" ||
    typeof next !== "object"
  ) {
    return false;
  }
  if (Array.isArray(previous) || Array.isArray(next)) {
    if (!Array.isArray(previous) || !Array.isArray(next) || previous.length !== next.length) {
      return false;
    }
    for (let index = 0; index < previous.length; index += 1) {
      if (!sameCacheValue(previous[index], next[index], ignoreCheckStamps)) return false;
    }
    return true;
  }
  if (
    Object.getPrototypeOf(previous) !== Object.prototype ||
    Object.getPrototypeOf(next) !== Object.prototype
  ) {
    return false;
  }
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  return (
    Object.keys(before).every(
      (key) =>
        (ignoreCheckStamps && key === "checkedAt") ||
        sameCacheValue(
          before[key],
          Object.hasOwn(after, key) ? after[key] : undefined,
          ignoreCheckStamps,
        ),
    ) && Object.keys(after).every((key) => Object.hasOwn(before, key) || after[key] === undefined)
  );
}

const CHECK_STAMP_SAVE_INTERVAL_MS = 5 * 60_000;

export const makeEnvironmentServerConfigState = Effect.fn("EnvironmentServerConfigState.make")(
  function* (
    subscription: ServerConfigSubscriptionOptions,
    // Merged into the state, so the cache keeps the lists for the next launch and for offline.
    machineCatalogs: Stream.Stream<ReadonlyArray<FetchedMachineCatalog>> = Stream.empty,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const cache = yield* Persistence.EnvironmentCacheStore;
    const environmentId = supervisor.target.environmentId;
    const registry = yield* Effect.serviceOption(AtomRegistry.AtomRegistry);
    const cachedConfig = yield* cache.loadServerConfig(environmentId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not load cached server configuration.").pipe(
          Effect.annotateLogs({
            environmentId,
            ...safeErrorLogAttributes(error),
          }),
          Effect.as(Option.none<ServerConfig>()),
        ),
      ),
    );
    const state = yield* SubscriptionRef.make<Option.Option<ServerConfigProjection>>(
      Option.map(cachedConfig, (cached) => ({
        config: withoutEnvironmentThemes(cached),
        latestEvent: cachedConfigSnapshotEvent(withoutEnvironmentThemes(cached)),
        source: "cache" as const,
      })),
    );
    const persistence = yield* Queue.sliding<ServerConfig>(1);
    const pendingPersistence = yield* Ref.make<Option.Option<ServerConfig>>(Option.none());
    let lastPersisted = Option.getOrUndefined(cachedConfig);
    let lastPersistedAt = 0;

    const persist = Effect.fn("EnvironmentServerConfigState.persist")(function* (
      config: ServerConfig,
    ) {
      // A cached stall would read as a fresh freeze on the next launch, and
      // serverTime changes every connect, which would rewrite the cache each time.
      // Pressure is live-only.
      const {
        environmentThemes: _themes,
        usageLimitSources: _sources,
        lastEventLoopStall: _stall,
        hostPressure: _pressure,
        serverTime: _serverTime,
        ...cacheable
      } = config;
      if (lastPersisted !== undefined && sameCacheValue(lastPersisted, cacheable)) {
        return true;
      }
      // Hosts re-stamp every provider's `checkedAt` each status check, every few seconds across
      // several hosts, and each save re-encodes the whole config with its model lists.
      const now = yield* Clock.currentTimeMillis;
      if (
        lastPersisted !== undefined &&
        now - lastPersistedAt < CHECK_STAMP_SAVE_INTERVAL_MS &&
        sameCacheValue(lastPersisted, cacheable, true)
      ) {
        return true;
      }
      const saved = yield* cache.saveServerConfig(environmentId, cacheable).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("Could not persist cached server configuration.").pipe(
            Effect.annotateLogs({
              environmentId,
              ...safeErrorLogAttributes(error),
            }),
            Effect.as(false),
          ),
        ),
      );
      if (saved) {
        lastPersisted = cacheable;
        lastPersistedAt = now;
      }
      return saved;
    });

    const persistPending = Effect.fn("EnvironmentServerConfigState.persistPending")(function* (
      config: ServerConfig,
    ) {
      if (!(yield* persist(config))) {
        return;
      }
      yield* Ref.update(pendingPersistence, (pending) =>
        Option.isSome(pending) && pending.value === config ? Option.none() : pending,
      );
    });

    yield* Effect.addFinalizer(() =>
      Ref.get(pendingPersistence).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (config) => persist(config).pipe(Effect.asVoid),
          }),
        ),
      ),
    );

    yield* runCachePersistence(persistence, persistPending).pipe(Effect.forkScoped);

    type Update = (
      current: Option.Option<ServerConfigProjection>,
    ) => Option.Option<ServerConfigProjection>;
    // Written and read inside the one update loop below.
    let fetchedCatalogs: ReadonlyArray<FetchedMachineCatalog> = [];
    const keybindingsOverridesOnly =
      subscription.omitKeybindings !== true && subscription.keybindingsOverridesOnly === true;
    const environmentThemes =
      typeof subscription.environmentThemes === "function"
        ? subscription.environmentThemes(supervisor.target)
        : subscription.environmentThemes === true;
    const configUpdates = subscribe(WS_METHODS.subscribeServerConfig, {
      ...(subscription.omitKeybindings === true ? { omitKeybindings: true } : {}),
      ...(keybindingsOverridesOnly
        ? {
            keybindingsOverridesOnly: true,
            keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
          }
        : {}),
      ...(subscription.sparseSettings === true
        ? {
            sparseSettings: true,
            settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
          }
        : {}),
      ...(environmentThemes ? { environmentThemes: true } : {}),
      ...(subscription.usageLimitSources === true ? { usageLimitSources: true } : {}),
      ...(subscription.hostPressure === true ? { hostPressure: true } : {}),
      ...(subscription.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
      ...(subscription.providerCatalogsOnDemand === true ? { providerCatalogsOnDemand: true } : {}),
      ...(subscription.providerCatalogDigests === true ? { providerCatalogDigests: true } : {}),
      ...(subscription.providerStatusDeltas === true ? { providerStatusDeltas: true } : {}),
      ...(subscription.modelCapabilityProfiles === true ? { modelCapabilityProfiles: true } : {}),
    }).pipe(
      Stream.map((event): Update => (current) => {
        const next = applyServerConfigProjection(current, event);
        return fetchedCatalogs.length === 0
          ? next
          : Option.map(next, (projection) =>
              withFetchedMachineCatalogs(projection, fetchedCatalogs),
            );
      }),
    );
    const catalogUpdates = machineCatalogs.pipe(
      Stream.map((catalogs): Update => (current) => {
        fetchedCatalogs = catalogs;
        return Option.map(current, (projection) =>
          withFetchedMachineCatalogs(projection, catalogs),
        );
      }),
    );

    // One loop for both sources, so a fetched catalog never overwrites a newer config event.
    yield* Stream.merge(configUpdates, catalogUpdates).pipe(
      Stream.runForEach((update) =>
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          const next = update(current);
          if (Option.isNone(next) || next.value === Option.getOrUndefined(current)) {
            return;
          }
          if (
            Option.isSome(current) &&
            Option.isSome(registry) &&
            current.value.config.settings !== next.value.config.settings
          ) {
            const before = current.value.config.settings;
            const after = next.value.config.settings;
            const projects = new Set([
              ...Object.keys(before.projectSettingsOverrides),
              ...Object.keys(after.projectSettingsOverrides),
            ]);
            if (
              before.remoteBranchDisplayDays !== after.remoteBranchDisplayDays ||
              before.hideMergedRemoteBranches !== after.hideMergedRemoteBranches ||
              [...projects].some(
                (id) =>
                  before.projectSettingsOverrides[id as ProjectId]?.remoteBranchDisplayDays !==
                    after.projectSettingsOverrides[id as ProjectId]?.remoteBranchDisplayDays ||
                  before.projectSettingsOverrides[id as ProjectId]?.hideMergedRemoteBranches !==
                    after.projectSettingsOverrides[id as ProjectId]?.hideMergedRemoteBranches,
              )
            ) {
              invalidateVcsRefs(registry.value, { environmentId }, false);
            }
          }
          yield* Ref.set(pendingPersistence, Option.some(next.value.config));
          yield* SubscriptionRef.set(state, next);
          yield* Queue.offer(persistence, next.value.config);
        }),
      ),
      Effect.forkScoped,
    );

    return state;
  },
);

function serverConfigStateChanges(
  environmentId: EnvironmentId,
  subscription: ServerConfigSubscriptionOptions,
  machineCatalogs: Stream.Stream<ReadonlyArray<FetchedMachineCatalog>>,
) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(
      makeEnvironmentServerConfigState(subscription, machineCatalogs).pipe(
        Effect.map((state) =>
          SubscriptionRef.changes(state).pipe(
            Stream.filterMap((projection) =>
              Option.match(projection, {
                onNone: () => Result.failVoid,
                onSome: (value) => Result.succeed(value),
              }),
            ),
          ),
        ),
      ),
    ),
  );
}

export interface EnvironmentServerWelcomeState {
  readonly currentSession: RpcSession | null;
  readonly welcomeSession: RpcSession | null;
  readonly welcome: ServerLifecycleWelcomePayload | null;
}

interface EnvironmentServerLifecycleState extends EnvironmentServerWelcomeState {
  readonly updateOutcome: Option.Option<ServerSelfUpdateOutcome>;
  readonly legacyThreadMigration: Option.Option<ServerLifecycleLegacyThreadMigrationPayload>;
}

const EMPTY_SERVER_LIFECYCLE_STATE: EnvironmentServerLifecycleState = {
  currentSession: null,
  welcomeSession: null,
  welcome: null,
  updateOutcome: Option.none(),
  legacyThreadMigration: Option.none(),
};

function applyServerLifecycleEvent(
  current: EnvironmentServerLifecycleState,
  session: RpcSession,
  event: {
    readonly type: "welcome" | "ready" | "legacyThreadMigration";
    readonly payload: unknown;
  },
): EnvironmentServerLifecycleState {
  if (current.currentSession !== session) return current;
  switch (event.type) {
    case "welcome":
      return {
        ...current,
        welcomeSession: session,
        welcome: event.payload as ServerLifecycleWelcomePayload,
      };
    case "ready": {
      const updateOutcome = (event.payload as ServerLifecycleReadyPayload).updateOutcome;
      return updateOutcome === undefined
        ? current
        : {
            ...current,
            updateOutcome: Option.some(updateOutcome),
          };
    }
    case "legacyThreadMigration":
      return {
        ...current,
        legacyThreadMigration: Option.some(
          event.payload as ServerLifecycleLegacyThreadMigrationPayload,
        ),
      };
  }
}

function resolveServerWelcomeState(
  state: EnvironmentServerWelcomeState,
): ServerLifecycleWelcomePayload | null {
  return state.currentSession === state.welcomeSession ? state.welcome : null;
}

const makeEnvironmentServerWelcomeState = Effect.fn("EnvironmentServerLifecycleState.make")(
  function* () {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const initialSession = Option.getOrNull(yield* SubscriptionRef.get(supervisor.session));
    const state = yield* SubscriptionRef.make<EnvironmentServerLifecycleState>({
      ...EMPTY_SERVER_LIFECYCLE_STATE,
      currentSession: initialSession,
    });

    const updateWithCurrentSession = Effect.fn(
      "EnvironmentServerLifecycleState.updateWithCurrentSession",
    )(function* (
      update: (
        current: EnvironmentServerLifecycleState,
        currentSession: RpcSession | null,
      ) => EnvironmentServerLifecycleState,
    ) {
      return yield* SubscriptionRef.modifyEffect(state, (current) =>
        SubscriptionRef.get(supervisor.session).pipe(
          Effect.map(
            (latestSession) =>
              [undefined, update(current, Option.getOrNull(latestSession))] as const,
          ),
        ),
      );
    });

    yield* SubscriptionRef.changes(supervisor.session).pipe(
      Stream.runForEach(() =>
        updateWithCurrentSession((current, currentSession) =>
          current.currentSession === currentSession ? current : { ...current, currentSession },
        ),
      ),
      Effect.forkScoped,
    );

    yield* subscribeDynamicWithSession(
      WS_METHODS.subscribeServerLifecycle,
      Effect.fn("EnvironmentServerLifecycleState.makeSubscribeInput")(function* (session) {
        yield* updateWithCurrentSession((current, currentSession) =>
          currentSession === session
            ? {
                ...current,
                currentSession,
                welcomeSession: session,
                welcome: null,
              }
            : current.currentSession === currentSession
              ? current
              : { ...current, currentSession },
        );
        return {};
      }),
    ).pipe(
      Stream.runForEach(([session, event]) =>
        updateWithCurrentSession((current, currentSession) =>
          applyServerLifecycleEvent(
            current.currentSession === currentSession ? current : { ...current, currentSession },
            session,
            event,
          ),
        ),
      ),
      Effect.forkScoped,
    );

    return state;
  },
);

function serverLifecycleStateChanges(environmentId: EnvironmentId) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(
      makeEnvironmentServerWelcomeState().pipe(
        Effect.map((state) =>
          SubscriptionRef.changes(state).pipe(Stream.changesWith((a, b) => a === b)),
        ),
      ),
    ),
  );
}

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

export function resolveServerConfigValue(
  projection: ServerConfigProjection | null,
  initialConfig: ServerConfig | null,
): ServerConfig | null {
  const config =
    projection?.source === "live" &&
    (initialConfig === null ||
      projection.config.environment.serverVersion === initialConfig.environment.serverVersion)
      ? projection.config
      : (initialConfig ?? projection?.config ?? null);
  // Older servers cannot opt out; their missing setting decodes to the new default of false.
  return config !== null &&
    config.environment.capabilities?.meituanIntegration !== true &&
    config.settings.meituanIntegrationEnabled === false
    ? { ...config, settings: { ...config.settings, meituanIntegrationEnabled: true } }
    : config;
}

/**
 * The provider-wide fields a workspace snapshot builds on. A live session, a sign-out, a
 * /usage-limits change, or a server rescan that changed the skills shows up here, so a snapshot
 * fetched before it no longer applies.
 */
const snapshotBasis = (provider: ServerProviderEntry | undefined) =>
  provider && {
    enabled: provider.enabled,
    models: provider.models,
    // The digest stands for the lists, which load with a snapshot and must not unseat it.
    ...(provider.catalogDigest === undefined
      ? { slashCommands: provider.slashCommands, skills: provider.skills }
      : { catalogDigest: provider.catalogDigest }),
    ...(provider.workspaceRescannedAt === undefined
      ? {}
      : { workspaceRescannedAt: provider.workspaceRescannedAt }),
  };

interface FetchedWorkspaceSnapshot {
  readonly instanceId: ProviderInstanceId;
  readonly snapshot: ServerProviderWorkspaceSnapshot;
  readonly basis: ReturnType<typeof snapshotBasis>;
}

const MAX_FETCHED_WORKSPACE_SNAPSHOTS = 32;

/**
 * Servers with `providerWorkspaceSnapshotsOnDemand` leave per-cwd snapshots out of the config,
 * so the ones this client fetched are merged back in. Older servers send every snapshot and
 * their drops, so their config is used as is.
 */
export function withFetchedWorkspaceSnapshots(
  config: ServerConfig,
  fetched: ReadonlyArray<FetchedWorkspaceSnapshot>,
): ServerConfig {
  if (
    fetched.length === 0 ||
    config.environment.capabilities.providerWorkspaceSnapshotsOnDemand !== true
  ) {
    return config;
  }
  return {
    ...config,
    providers: config.providers.map((provider) => {
      // A dropped snapshot reads as lost, and the composer fetches it again.
      const own = fetched.filter(
        (entry) =>
          entry.instanceId === provider.instanceId &&
          Equal.equals(entry.basis, snapshotBasis(provider)),
      );
      return own.length === 0
        ? provider
        : { ...provider, workspaceSnapshots: own.map((entry) => entry.snapshot) };
    }),
  };
}

export function recordFetchedWorkspaceSnapshot(
  current: ReadonlyArray<FetchedWorkspaceSnapshot>,
  input: { readonly instanceId: ProviderInstanceId; readonly cwd: string; readonly fresh: boolean },
  providers: ServerConfig["providers"],
  configProvider: ServerProviderEntry | undefined,
): ReadonlyArray<FetchedWorkspaceSnapshot> {
  const basis = snapshotBasis(configProvider);
  const snapshot = providers
    .find((provider) => provider.instanceId === input.instanceId)
    ?.workspaceSnapshots?.find((candidate) => candidate.cwd === input.cwd);
  const stored = current.find(
    (entry) => entry.instanceId === input.instanceId && entry.snapshot.cwd === input.cwd,
  );
  // A cached answer from the server would otherwise re-render every config reader.
  if (
    !input.fresh &&
    snapshot &&
    stored &&
    Equal.equals(stored.snapshot, snapshot) &&
    Equal.equals(stored.basis, basis)
  ) {
    return current;
  }
  // A fresh scan drops the cwd's snapshots for every provider, as the server does.
  const kept = current.filter(
    (entry) =>
      entry.snapshot.cwd !== input.cwd || (!input.fresh && entry.instanceId !== input.instanceId),
  );
  if (!snapshot) return kept.length === current.length ? current : kept;
  return [...kept, { instanceId: input.instanceId, snapshot, basis }].slice(
    -MAX_FETCHED_WORKSPACE_SNAPSHOTS,
  );
}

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

export function createServerEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore | R,
    E
  >,
  options: {
    readonly initialConfigValueAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<ServerConfig | null>;
    readonly omitKeybindings?: boolean;
    readonly keybindingsOverridesOnly?: boolean;
    readonly sparseSettings?: boolean;
    readonly environmentThemes?: ServerConfigSubscriptionOptions["environmentThemes"];
    readonly usageLimitSources?: boolean;
    readonly hostPressure?: boolean;
    readonly usageLimitsCommand?: boolean;
    readonly providerCatalogsOnDemand?: boolean;
    readonly updateSshServer?: (
      target: ServerUpdateTarget,
      config: ServerConfig | null,
    ) => Effect.Effect<ServerSelfUpdateResult | undefined, ServerSelfUpdateError, R>;
    readonly providerCatalogDigests?: boolean;
    readonly providerStatusDeltas?: boolean;
    readonly modelCapabilityProfiles?: boolean;
    /** Machine refresh replies carry no providers; the config stream already delivers them. */
    readonly omitRefreshedProviders?: boolean;
  },
) {
  const configScheduler = createAtomCommandScheduler();
  const updateScheduler = createAtomCommandScheduler();
  const forcedFreshUsageEnvironments = new Set<EnvironmentId>();
  const configConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  const requestKeybindingsOverridesOnly =
    options.omitKeybindings !== true && options.keybindingsOverridesOnly === true;
  const fetchedMachineCatalogsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<FetchedMachineCatalog>>([]).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:server:fetched-machine-catalogs:${environmentId}`),
    ),
  );
  const configProjectionFamily = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom((get) =>
        serverConfigStateChanges(
          environmentId,
          {
            ...(options.omitKeybindings === true ? { omitKeybindings: true } : {}),
            ...(requestKeybindingsOverridesOnly ? { keybindingsOverridesOnly: true } : {}),
            ...(options.sparseSettings === true ? { sparseSettings: true } : {}),
            ...(options.environmentThemes !== undefined
              ? { environmentThemes: options.environmentThemes }
              : {}),
            ...(options.usageLimitSources === true ? { usageLimitSources: true } : {}),
            ...(options.hostPressure === true ? { hostPressure: true } : {}),
            ...(options.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
            ...(options.providerCatalogsOnDemand === true
              ? { providerCatalogsOnDemand: true }
              : {}),
            ...(options.providerCatalogDigests === true ? { providerCatalogDigests: true } : {}),
            ...(options.providerStatusDeltas === true ? { providerStatusDeltas: true } : {}),
            ...(options.modelCapabilityProfiles === true ? { modelCapabilityProfiles: true } : {}),
          },
          // Scoped to the stream, which restarts with every new session.
          AtomRegistry.toStream(get.registry, fetchedMachineCatalogsAtom(environmentId)),
        ),
      )
      .pipe(
        Atom.setIdleTTL(5 * 60_000),
        Atom.withLabel(`environment-data:server:config-projection:${environmentId}`),
      ),
  );
  const configProjection = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeServerConfig>;
  }) => configProjectionFamily(target.environmentId);
  const fetchedWorkspaceSnapshotsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<FetchedWorkspaceSnapshot>>([]).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:server:fetched-workspace-snapshots:${environmentId}`),
    ),
  );
  const emptyConfigAtom = Atom.make<ServerConfig | null>(null).pipe(
    Atom.withLabel("environment-data:server:config:empty"),
  );
  const configValueAtom = Atom.family((environmentId: EnvironmentId | null) => {
    if (environmentId === null) {
      return emptyConfigAtom;
    }
    let previousProviders: ServerConfig["providers"] | undefined;
    return Atom.make((get): ServerConfig | null => {
      const projection = AsyncResult.getOrElse(
        get(configProjection({ environmentId, input: {} })),
        () => null,
      );
      const config = resolveServerConfigValue(
        projection,
        get(options.initialConfigValueAtom(environmentId)),
      );
      if (config === null) return null;
      const merged = withFetchedWorkspaceSnapshots(
        config,
        get(fetchedWorkspaceSnapshotsAtom(environmentId)),
      );
      if (merged === config) return config;
      // Keep provider identities stable across config events; the projection already reuses the rest.
      previousProviders = reuseUnchanged(previousProviders, merged.providers);
      return { ...merged, providers: previousProviders };
    }).pipe(Atom.withLabel(`environment-data:server:config:${environmentId}`));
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
      let targetVersion = target.input.targetVersion;
      let fromVersion =
        atomRegistry.get(configValueAtom(target.environmentId))?.environment.serverVersion ??
        targetVersion;
      let currentStage: ServerUpdateStage = "downloading";
      let desktopCommitLostTransport = false;
      atomRegistry.set(stateAtom, {
        status: "running",
        stage: currentStage,
        fromVersion,
        targetVersion,
      });

      return Effect.gen(function* () {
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
        const result = yield* configScheduler.schedule(
          atomRegistry,
          configConcurrency,
          target,
          Effect.gen(function* () {
            const currentConfig = atomRegistry.get(configValueAtom(target.environmentId));
            fromVersion = currentConfig?.environment.serverVersion ?? targetVersion;
            atomRegistry.set(stateAtom, {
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
            const sshResult =
              currentConfig?.environment.capabilities.serverSelfUpdate == null &&
              target.input.channel === undefined
                ? yield* options.updateSshServer?.(target, currentConfig) ?? Effect.undefined
                : undefined;
            let updateResult: ServerSelfUpdateResult;
            if (sshResult != null) {
              updateResult = sshResult;
            } else if (supportsProgress) {
              let receivedProgress = false;
              const terminal = yield* Ref.make<Option.Option<ServerSelfUpdateResult>>(
                Option.none(),
              );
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
                    Effect.sync(() => {
                      receivedProgress ||= event.type === "progress";
                      const state = serverUpdateStateForProgressEvent(
                        fromVersion,
                        targetVersion,
                        event,
                      );
                      currentStage = state.stage;
                      atomRegistry.set(stateAtom, state);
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

            if (
              updateResult.method === "desktop-app" &&
              updateResult.desktopUpdateToken !== undefined
            ) {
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
            atomRegistry.set(stateAtom, {
              status: "running",
              stage: currentStage,
              fromVersion,
              targetVersion,
              ...(updateResult.updateId === undefined ? {} : { updateId: updateResult.updateId }),
            });
            return updateResult;
          }).pipe(Effect.mapError(localizeServerSelfUpdateError)),
        );

        // A track switch's desktop host already on its track's newest build only saved the
        // track; nothing restarts.
        if (
          result.method === "desktop-app" &&
          result.desktopUpdateToken === undefined &&
          result.targetVersion === fromVersion
        ) {
          atomRegistry.set(stateAtom, IDLE_SERVER_UPDATE_STATE);
          return result;
        }

        yield* nudgeReconnectDuringUpdateRestart({
          stateChanges: environmentRegistry.stateChanges(target.environmentId),
          retryNow: environmentRegistry.retryNow(target.environmentId),
        }).pipe(Effect.forkChild);

        if (result.method === "desktop-app" && desktopCommitLostTransport) {
          yield* Deferred.await(desktopReconnected).pipe(
            Effect.timeout(SERVER_UPDATE_RESUME_TIMEOUT),
          );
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

        atomRegistry.set(stateAtom, IDLE_SERVER_UPDATE_STATE);
        return result;
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit)) {
              return;
            }
            if (Cause.hasInterruptsOnly(exit.cause)) {
              atomRegistry.set(stateAtom, IDLE_SERVER_UPDATE_STATE);
              return;
            }
            atomRegistry.set(stateAtom, {
              status: "failed",
              stage: currentStage,
              fromVersion,
              targetVersion,
              ...serverUpdateFailure(Cause.squash(exit.cause)),
            });
          }),
        ),
      );
    }),
  });
  const settingsValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(configValueAtom(environmentId))?.settings ?? null).pipe(
      Atom.withLabel(`environment-data:server:settings:${environmentId}`),
    ),
  );
  const hiddenThreadTagsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const settings = get(settingsValueAtom(environmentId));
      if (settings?.hideTaggedThreads !== true) return null;
      // Tags are trimmed on write; trim hand-edited entries so " private" still matches.
      const tags = settings.hiddenThreadTags.map((tag) => tag.trim()).filter((tag) => tag !== "");
      return tags.length > 0 ? tags : null;
    }).pipe(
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
  /** Whether the environment's Labs → Thread groups setting is on. Off until its config loads. */
  const threadGroupsEnabledAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(settingsValueAtom(environmentId))?.threadGroupsEnabled === true).pipe(
      Atom.withLabel(`environment-data:server:thread-groups-enabled:${environmentId}`),
    ),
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
  // Changes only when what `tools.list` reads does: MCP/skill settings or providers' skill scans.
  const toolsListInputs = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const settings = get(settingsValueAtom(environmentId));
      const providers = get(providersValueAtom(environmentId));
      return {
        mcpServers: settings?.mcpServers ?? null,
        disabledSkills: settings?.disabledSkills ?? null,
        meituanIntegrationEnabled: settings?.meituanIntegrationEnabled ?? false,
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
        enabled: settings?.mcpGatewayEnabled ?? false,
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
      .atom(serverLifecycleStateChanges(environmentId), {
        initialValue: EMPTY_SERVER_LIFECYCLE_STATE,
      })
      .pipe(
        Atom.setIdleTTL(5 * 60_000),
        Atom.withLabel(`environment-data:server:lifecycle-state:${environmentId}`),
      ),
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
            ? [{ environmentId, status: result.value }]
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
  const updateSettings = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:server:update-settings",
    tag: WS_METHODS.serverUpdateSettings,
    scheduler: configScheduler,
    concurrency: configConcurrency,
    execute: (input) => {
      const requestSparse =
        input.sparseResult ?? (options.sparseSettings === true ? true : undefined);
      return requestGuarded(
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
    },
  });
  const workItemsLive = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:server:work-items:live",
    tag: WS_METHODS.workItemsSubscribe,
  });
  const issueWorkItemsFamily = Atom.family((key: string) => {
    const [environmentId, urls] = JSON.parse(key) as [EnvironmentId | null, string[]];
    return Atom.make((get) => {
      const tracked = new Map<string, WorkItemSummary>();
      if (!environmentId || get(configValueAtom(environmentId))?.workItemDelivery !== true)
        return tracked;
      for (let offset = 0; offset < urls.length; offset += 100) {
        const result = get(
          workItemsLive({
            environmentId,
            input: { issueUrls: urls.slice(offset, offset + 100), limit: 100 },
          }),
        );
        for (const item of AsyncResult.getOrElse(result, () => null)?.items ?? [])
          if (item.issue) tracked.set(item.issue.url, item);
      }
      return tracked;
    });
  });

  // Bumped by every command that can change Router inbox items, so the overview refetches on
  // success instead of waiting for its low-frequency safety poll.
  const botRouterRefreshVersion = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:bot:router-refresh-version:${environmentId}`),
    ),
  );
  const bumpBotRouterRefresh = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) =>
    Effect.sync(() => {
      const atom = botRouterRefreshVersion(environmentId);
      registry.set(atom, registry.get(atom) + 1);
    });
  const botMemoryRefreshVersion = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:bot:memory-refresh-version:${environmentId}`),
    ),
  );
  const bumpBotMemoryRefresh = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) =>
    Effect.sync(() => {
      const atom = botMemoryRefreshVersion(environmentId);
      registry.set(atom, registry.get(atom) + 1);
    });
  const spotlightExclusionRefreshVersion = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(
      Atom.keepAlive,
      Atom.withLabel(
        `environment-data:server:spotlight-exclusion-refresh-version:${environmentId}`,
      ),
    ),
  );
  const bumpSpotlightExclusionRefresh = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) =>
    Effect.sync(() => {
      const atom = spotlightExclusionRefreshVersion(environmentId);
      registry.set(atom, registry.get(atom) + 1);
    });
  const botRouterRefreshSessionIds = new WeakMap<RpcSession, number>();
  let nextBotRouterRefreshSessionId = 0;
  const botRouterServerRefreshRevisionStream = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:bot:router-refresh-revision",
    subscribe: (_input: Record<string, never>) =>
      subscribeDynamicWithSession(WS_METHODS.botRouterSubscribeRefreshes, () =>
        Effect.succeed({}),
      ).pipe(
        Stream.map(([session, revision]) => {
          let sessionId = botRouterRefreshSessionIds.get(session);
          if (sessionId === undefined) {
            sessionId = nextBotRouterRefreshSessionId += 1;
            botRouterRefreshSessionIds.set(session, sessionId);
          }
          return `${sessionId}:${revision}`;
        }),
        Stream.changes,
      ),
    idleTtlMs: 0,
  });
  const botRouterServerRefreshRevision = Atom.family((environmentId: EnvironmentId) =>
    Atom.map(botRouterServerRefreshRevisionStream({ environmentId, input: {} }), (result) =>
      AsyncResult.getOrElse(result, () => null),
    ).pipe(Atom.withLabel(`environment-data:bot:router-refresh-revision:${environmentId}`)),
  );
  // A compact fingerprint of the live task list, so a new or changed item re-derives delivery
  // blockers; skipped entirely unless this server advertises the work-items feature.
  const botRouterRefreshInputs = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const version = get(botRouterRefreshVersion(environmentId));
      const serverRevision = get(botRouterServerRefreshRevision(environmentId));
      if (get(configValueAtom(environmentId))?.workItems !== true)
        return `v:${version}:s:${String(serverRevision)}`;
      const result = AsyncResult.getOrElse(
        get(workItemsLive({ environmentId, input: { limit: 50 } })),
        () => null,
      );
      const fingerprint =
        result === null
          ? ""
          : result.items
              .map(
                (item) =>
                  `${item.id}:${item.version}:${item.updatedAt}:${item.issue?.url ?? ""}:${item.deliverySummary?.progress ?? ""}:${item.deliverySummary?.error ?? ""}:${item.deliverySummary?.releaseSkipped ?? ""}:${item.deliverySummary?.activeMcmThreadId ?? ""}`,
              )
              .join("|");
      return `${version}:${String(serverRevision)}:${fingerprint}`;
    }).pipe(Atom.withLabel(`environment-data:bot:router-refresh-inputs:${environmentId}`)),
  );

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

  return {
    issueWorkItems: (environmentId: EnvironmentId | null, urls: ReadonlyArray<string>) =>
      issueWorkItemsFamily(JSON.stringify([environmentId, [...new Set(urls)].sort()])),
    configValueAtom,
    wechat: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:wechat",
      tag: WS_METHODS.wechatSubscribe,
      idleTtlMs: 0,
    }),
    mutateWechat: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:wechat:mutate",
      tag: WS_METHODS.wechatMutate,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    sendWechat: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:wechat:send",
      tag: WS_METHODS.wechatSend,
    }),
    daxiangApproval: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:daxiang-approval",
      subscribe: subscribeDaxiangApproval,
      idleTtlMs: 0,
    }),
    mutateDaxiangApproval: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:daxiang-approval:mutate",
      tag: WS_METHODS.daxiangApprovalMutate,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    meituanOidc: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:meituan-oidc",
      subscribe: subscribeMeituanOidc,
      idleTtlMs: 0,
    }),
    mutateMeituanOidc: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:meituan-oidc:mutate",
      tag: WS_METHODS.meituanOidcMutate,
    }),
    residualWorktrees: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:managed-worktrees:list-residuals",
      tag: WS_METHODS.managedWorktreesListResiduals,
    }),
    removeResidualWorktrees: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:managed-worktrees:remove-residuals",
      tag: WS_METHODS.managedWorktreesRemoveResiduals,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    managedWorktrees: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:managed-worktrees:list",
      tag: WS_METHODS.managedWorktreesList,
    }),
    removeManagedWorktrees: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:managed-worktrees:remove",
      tag: WS_METHODS.managedWorktreesRemove,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    restoreManagedWorktrees: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:managed-worktrees:restore",
      tag: WS_METHODS.managedWorktreesRestore,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    workspaceCheckout: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:workspace:checkout",
      tag: WS_METHODS.workspaceCheckout,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.threadId}`,
      },
    }),
    workspaceRecovery: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:workspace:recovery",
      tag: WS_METHODS.workspaceRecovery,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.threadId}`,
      },
    }),
    runStorageCleanup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:run-storage-cleanup",
      tag: WS_METHODS.serverRunStorageCleanup,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    skills: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:skills",
      tag: WS_METHODS.skillsSubscribe,
      idleTtlMs: 0,
    }),
    inspectSkills: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:skills:inspect",
      tag: WS_METHODS.skillsInspect,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    mutateSkills: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:skills:mutate",
      tag: WS_METHODS.skillsMutate,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    exportSkill: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:skills:export",
      tag: WS_METHODS.skillsExport,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    previewSkillCopy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:skills:preview-copy",
      tag: WS_METHODS.skillsPreviewCopy,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    copySkill: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:skills:copy",
      tag: WS_METHODS.skillsCopy,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    prepareTriage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:prepare-triage",
      tag: WS_METHODS.serverPrepareTriage,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    ensureBot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:ensure-bot",
      tag: WS_METHODS.botEnsure,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    /** Bot watchdog health for the Bot itself and every supervised target. */
    botWatchdogSnapshot: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:bot:watchdog-snapshot",
      tag: WS_METHODS.botWatchdogGetSnapshot,
      // Router actions (reset circuit, recover, mute) change this snapshot too; refetch on the
      // same bump that refreshes the overview instead of waiting for a manual reload.
      refreshTrigger: ({ environmentId }) => botRouterRefreshVersion(environmentId),
    }),
    /** Global Router overview: context usage, bypassed event totals, inbox items and lanes. */
    botRouterOverview: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:bot:router-overview",
      tag: WS_METHODS.botRouterGetOverview,
      refreshTrigger: ({ environmentId }) => botRouterRefreshInputs(environmentId),
    }),
    /** One supervision lane's external task contract (`lanes/<id>.md`). */
    botLaneRead: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:bot:lane-read",
      tag: WS_METHODS.botLaneRead,
    }),
    /** Manual recovery, circuit reset and mute controls, gated by the RPC permission atom. */
    botWatchdogAction: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot:watchdog-action",
      tag: WS_METHODS.botWatchdogAction,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.threadId}`,
      },
      onSuccess: ({ environmentId }, registry) => bumpBotRouterRefresh(registry, environmentId),
    }),
    /** Lazily create a supervision lane and start its task contract. */
    botLaneEnsure: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot:lane-ensure",
      tag: WS_METHODS.botLaneEnsure,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.targetThreadId}`,
      },
      onSuccess: ({ environmentId }, registry) => bumpBotRouterRefresh(registry, environmentId),
    }),
    /** Dismiss a high-signal Router inbox item without acting on its thread. */
    botRouterDismissInboxItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot:router-dismiss-inbox-item",
      tag: WS_METHODS.botRouterDismissInboxItem,
      onSuccess: ({ environmentId }, registry) => bumpBotRouterRefresh(registry, environmentId),
    }),
    /** Dismiss multiple Router inbox items in one round-trip (grouped updates or Clear all). */
    botRouterDismissInboxItems: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot:router-dismiss-inbox-items",
      tag: WS_METHODS.botRouterDismissInboxItems,
      onSuccess: ({ environmentId }, registry) => bumpBotRouterRefresh(registry, environmentId),
    }),
    /** Persistent Bot workspace `MEMORY.md` snapshot. */
    botMemory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:bot:memory",
      tag: WS_METHODS.botMemoryRead,
      refreshTrigger: ({ environmentId }) => botMemoryRefreshVersion(environmentId),
      refreshIntervalMs: 30_000,
    }),
    /** Replace or append to Bot workspace `MEMORY.md`. */
    botMemoryUpdate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot:memory-update",
      tag: WS_METHODS.botMemoryUpdate,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
      onSuccess: ({ environmentId }, registry) => bumpBotMemoryRefresh(registry, environmentId),
    }),
    /** Confirm one proposed external issue from the Router inbox. */
    botRouterConfirmIssueCreate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot:router-confirm-issue-create",
      tag: WS_METHODS.botRouterConfirmIssueCreate,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.itemId}`,
      },
      onSuccess: ({ environmentId }, registry) => bumpBotRouterRefresh(registry, environmentId),
    }),
    /** One click on a pre-triage proposal: start a lane, clarify, add a Todo, or ignore it. */
    botRouterActOnTriage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot:router-act-on-triage",
      tag: WS_METHODS.botRouterActOnTriage,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.itemId}`,
      },
      onSuccess: ({ environmentId }, registry) => bumpBotRouterRefresh(registry, environmentId),
    }),
    databaseStorage,
    databaseCompactionRecommendations,
    reclaimDatabaseSpace: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:reclaim-database-space",
      tag: WS_METHODS.serverReclaimDatabaseSpace,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    storageCleanupReport: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:storage-cleanup-report",
      tag: WS_METHODS.serverGetStorageCleanupReport,
      idleTtlMs: 0,
    }),
    updateStateAtom,
    settingsValueAtom,
    hiddenThreadTagsAtom,
    threadGroupsEnabledAtom,
    usageModelFilterAtom,
    providersValueAtom,
    /** A thread's MCP servers and skills; `enabled` reads its overrides as of the last fetch. */
    toolsList: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:tools-list",
      tag: WS_METHODS.toolsList,
      refreshTrigger: ({ environmentId }) => toolsListInputs(environmentId),
    }),
    /** The environment's MCP servers, or a project's own, as the Labs gateway sees them. */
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
    validateProviderEndpoint: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:endpoint-validate",
      tag: WS_METHODS.providerEndpointValidate,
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
    hostResources: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:host-resources",
      idleTtlMs: 0,
      staleTimeMs: 5_000,
      execute: (input: EnvironmentRpcInput<typeof WS_METHODS.serverGetHostResources>) =>
        request(WS_METHODS.serverGetHostResources, input).pipe(Effect.timeout("5 seconds")),
    }),
    /** The same snapshot, refreshed while a thread's details card shows machine load. */
    liveHostResources: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:live-host-resources",
      idleTtlMs: 0,
      staleTimeMs: 15_000,
      refreshIntervalMs: 15_000,
      execute: (input: EnvironmentRpcInput<typeof WS_METHODS.serverGetHostResources>) =>
        request(WS_METHODS.serverGetHostResources, input).pipe(Effect.timeout("5 seconds")),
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
    workItemsLive,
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
    scheduledTasksLive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:scheduled-tasks:live",
      tag: WS_METHODS.scheduledTasksSubscribe,
    }),
    // A cold transcript scan is measured in seconds, so persist settled daily summaries
    // locally and keep results warm across window switches and revisits. Automatic reads
    // allow the server to reuse a recent superset scan; explicit Refresh forces a fresh scan.
    usageSummary: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:usage-summary",
      tag: WS_METHODS.serverGetUsageSummary,
      persistence: usageSummaryPersistence,
      staleTimeMs: USAGE_STALE_TIME_MS,
      idleTtlMs: USAGE_IDLE_TTL_MS,
      refreshTrigger: ({ environmentId }) => usageScanSettingsAtom(environmentId),
      execute: Effect.fn("serverEnvironment.usageSummary")(function* (
        input: UsageSummaryInput,
        emit: (value: UsageSummary) => Effect.Effect<void>,
        previous: Option.Option<UsageSummary>,
      ) {
        const { target } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const forced = forcedFreshUsageEnvironments.delete(target.environmentId);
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
    // Derived from the shared lifecycle state so welcome, update outcome, and migration share one
    // `subscribeServerLifecycle` stream instead of opening three.
    updateOutcome: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeServerLifecycle>;
    }) => updateOutcomeFamily(target.environmentId),
    legacyThreadMigration: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeServerLifecycle>;
    }) => legacyThreadMigrationFamily(target.environmentId),
    usageLimitLogin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:usage-limit-login",
      tag: WS_METHODS.usageLimitLogin,
    }),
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
      // A rescan during the request must leave the stored basis behind the new stamp.
      onStart: ({ environmentId, input }, registry) =>
        registry
          .get(configValueAtom(environmentId))
          ?.providers.find((provider) => provider.instanceId === input.instanceId),
      execute: (input, registry, environmentId) => {
        const { instanceId, cwd } = input;
        const provider =
          instanceId === undefined || cwd === undefined
            ? undefined
            : registry
                .get(configValueAtom(environmentId))
                ?.providers.find((candidate) => candidate.instanceId === instanceId);
        return requestGuarded(WS_METHODS.serverRefreshProviders, {
          ...input,
          workspaceSnapshotsOnDemand: true,
          ...(options.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
          ...(options.providerCatalogsOnDemand === true ? { providerCatalogsOnDemand: true } : {}),
          ...(options.omitRefreshedProviders === true ? { omitProviders: true } : {}),
          // The held lists are stale or missing, so the cwd snapshot brings the current ones.
          ...(provider?.catalogDigest !== undefined &&
          provider.loadedCatalogDigest !== provider.catalogDigest
            ? { machineCatalog: true }
            : {}),
        });
      },
      onSuccess: ({ environmentId, input }, registry, result, startedProvider) =>
        Effect.sync(() => {
          const { instanceId, cwd } = input;
          if (instanceId === undefined || cwd === undefined) return;
          const refreshed = result.providers.find((provider) => provider.instanceId === instanceId);
          if (refreshed?.catalogDigest !== undefined) {
            const catalog = {
              instanceId,
              digest: refreshed.catalogDigest,
              slashCommands: refreshed.slashCommands,
              skills: refreshed.skills,
            };
            registry.update(fetchedMachineCatalogsAtom(environmentId), (current) => [
              ...current.filter((entry) => entry.instanceId !== instanceId),
              catalog,
            ]);
          }
          registry.update(fetchedWorkspaceSnapshotsAtom(environmentId), (current) =>
            recordFetchedWorkspaceSnapshot(
              current,
              { instanceId, cwd, fresh: input.fresh === true },
              result.providers,
              startedProvider,
            ),
          );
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
      execute: (input) => {
        const requestOverridesOnly =
          input.overridesOnly ?? (requestKeybindingsOverridesOnly ? true : undefined);
        return requestGuarded(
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
      },
    }),
    removeKeybinding: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:remove-keybinding",
      tag: WS_METHODS.serverRemoveKeybinding,
      scheduler: configScheduler,
      concurrency: configConcurrency,
      execute: (input) => {
        const requestOverridesOnly =
          input.overridesOnly ?? (requestKeybindingsOverridesOnly ? true : undefined);
        return requestGuarded(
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
      },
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
    mutateWorkItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:work-items:mutate",
      tag: WS_METHODS.workItemsMutate,
      onSuccess: ({ environmentId }, registry) => bumpBotRouterRefresh(registry, environmentId),
    }),
    generateWorkItemDraft: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:work-items:generate-draft",
      tag: WS_METHODS.workItemsGenerateDraft,
    }),
    createWorkItemIssue: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:work-items:create-issue",
      tag: WS_METHODS.workItemsCreateIssue,
      onSuccess: ({ environmentId }, registry) => bumpBotRouterRefresh(registry, environmentId),
    }),
    associateWorkItemIssue: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:work-items:associate-issue",
      tag: WS_METHODS.workItemsAssociateIssue,
      onSuccess: ({ environmentId }, registry) => bumpBotRouterRefresh(registry, environmentId),
    }),
    refreshWorkItemDelivery: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:work-items:refresh-delivery",
      tag: WS_METHODS.workItemsRefreshDelivery,
      onSuccess: ({ environmentId }, registry) => bumpBotRouterRefresh(registry, environmentId),
    }),
    createWorkItemMcmPlan: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:work-items:create-mcm-plan",
      tag: WS_METHODS.workItemsCreateMcmPlan,
      onSuccess: ({ environmentId }, registry) => bumpBotRouterRefresh(registry, environmentId),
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
    refreshUsageRates: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:refresh-usage-rates",
      tag: WS_METHODS.serverRefreshUsageRates,
      onStart: ({ environmentId }) => {
        forcedFreshUsageEnvironments.add(environmentId);
      },
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
    }),
    checkOtlpEndpoint: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:check-otlp-endpoint",
      tag: WS_METHODS.serverCheckOtlpEndpoint,
    }),
    spotlightExclusion: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:spotlight-exclusion",
      tag: WS_METHODS.serverGetSpotlightExclusion,
      idleTtlMs: 0,
      refreshTrigger: ({ environmentId }) => spotlightExclusionRefreshVersion(environmentId),
    }),
    setSpotlightExclusion: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:set-spotlight-exclusion",
      tag: WS_METHODS.serverSetSpotlightExclusion,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
      onSuccess: ({ environmentId }, registry) =>
        bumpSpotlightExclusionRefresh(registry, environmentId),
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
