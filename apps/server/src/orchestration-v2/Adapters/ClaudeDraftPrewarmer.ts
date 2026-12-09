import {
  defaultInstanceIdForDriver,
  type ModelSelection,
  type ProjectId,
  ProviderDriverKind,
  type ProviderInstanceId,
  type RuntimeMode,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import type {
  CanUseTool,
  HookCallback,
  Options as ClaudeQueryOptions,
  PermissionMode,
  Settings as ClaudeSdkSettings,
} from "@anthropic-ai/claude-agent-sdk";
import type * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";

/** Hard idle TTL for an unclaimed standby Claude SDK session so A5/A6/A10 stay at 0 MB delta. */
export const STANDBY_CLAUDE_IDLE_TTL_MS = 20_000;
const DEFAULT_PENDING_CLAIM_TTL_MS = 5_000;
const STANDBY_DISPOSE_TIMEOUT_MS = 5_000;
const MAX_REMEMBERED_PROJECT_SELECTIONS = 64;
const DEFAULT_CLAUDE_INSTANCE_ID = defaultInstanceIdForDriver(
  ProviderDriverKind.make("claudeAgent"),
);

export interface StandbyClaudeCallbackHandlers {
  readonly canUseTool: CanUseTool;
  readonly onUserDialog: NonNullable<ClaudeQueryOptions["onUserDialog"]>;
  readonly onElicitation: NonNullable<ClaudeQueryOptions["onElicitation"]>;
  readonly onStop: HookCallback;
}

export interface StandbyClaudeCallbackDelegate {
  current: StandbyClaudeCallbackHandlers | null;
  readonly canUseTool: CanUseTool;
  readonly onUserDialog: NonNullable<ClaudeQueryOptions["onUserDialog"]>;
  readonly onElicitation: NonNullable<ClaudeQueryOptions["onElicitation"]>;
  readonly onStop: HookCallback;
}

function makeStandbyClaudeCallbackDelegate(): StandbyClaudeCallbackDelegate {
  const delegate: StandbyClaudeCallbackDelegate = {
    current: null,
    canUseTool: (toolName, toolInput, options) =>
      delegate.current !== null
        ? delegate.current.canUseTool(toolName, toolInput, options)
        : Promise.resolve({
            behavior: "deny",
            message: "Standby Claude session is not attached to an active turn.",
          }),
    onUserDialog: (request, options) =>
      delegate.current !== null
        ? delegate.current.onUserDialog(request, options)
        : Promise.resolve({ behavior: "cancelled" as const }),
    onElicitation: (request, options) =>
      delegate.current !== null
        ? delegate.current.onElicitation(request, options)
        : Promise.resolve({ action: "cancel" as const }),
    onStop: (input, toolUseID, options) =>
      delegate.current !== null
        ? delegate.current.onStop(input, toolUseID, options)
        : Promise.resolve({}),
  };
  return delegate;
}

export interface StandbyClaudeCompatibility {
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
  /** Token-normalized effective query policy key (omits only t3-code Authorization header). */
  readonly policyKey: string;
  readonly modelIdentity: string;
  readonly apiModelId: string;
  readonly permissionMode: PermissionMode | undefined;
  readonly browserToolsAvailable: boolean;
  readonly deviceToolsAvailable: boolean;
  readonly backgroundWaitAvailable: boolean;
  readonly linkedEnvironments: boolean;
  readonly pullRequestLinking: boolean;
  readonly mcpEndpoint: string;
  readonly agentFeedback: string;
  readonly promptSuggestions: boolean;
  readonly appendSystemPromptFileText: string | undefined;
  readonly toolSearchOverride: string | undefined;
  readonly launchArgSettingsJson: string;
}

export interface StandbyClaudeOpenedQuery<
  TQuerySession = unknown,
  TProgram = unknown,
  TSelection = unknown,
  TPolicy = unknown,
> {
  readonly querySession: TQuerySession;
  readonly program: TProgram;
  readonly selection: TSelection;
  readonly queryPolicy: TPolicy;
  readonly launchArgSettings: ClaudeSdkSettings | undefined;
  readonly compatibility: StandbyClaudeCompatibility;
  readonly isAlive: () => boolean;
  readonly close: Effect.Effect<void>;
}

export interface StandbyClaudeWarmOpenInput {
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly nativeSessionId: string;
  readonly provisionalThreadId: ThreadId;
  readonly provisionalMcpConfig: McpProviderSession.McpProviderSessionConfig;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly settings: ServerSettings;
  readonly callbacks: StandbyClaudeCallbackDelegate;
}

export interface RegisteredClaudeDraftPrewarmAdapter {
  readonly instanceId: ProviderInstanceId;
  readonly allocateSessionId: Effect.Effect<string>;
  readonly defaultModelSelection: Effect.Effect<ModelSelection | null>;
  readonly normalizeCwd: (cwd: string) => Effect.Effect<string>;
  readonly resolveMcpCapabilities: (input: {
    readonly projectId: ProjectId;
    readonly settings: ServerSettings;
  }) => Effect.Effect<
    | {
        readonly eligible: true;
        readonly browserToolsAvailable: boolean;
        readonly deviceToolsAvailable: boolean;
        readonly backgroundWaitAvailable: boolean;
      }
    | { readonly eligible: false }
  >;
  readonly openStandbyQuery: (
    input: StandbyClaudeWarmOpenInput,
  ) => Effect.Effect<StandbyClaudeOpenedQuery | null>;
}

interface StandbyClaudeSlot {
  readonly id: string;
  readonly instanceId: ProviderInstanceId;
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly modelSelectionKey: string;
  readonly runtimeMode: RuntimeMode;
  readonly nativeSessionId: string;
  readonly provisionalThreadId: ThreadId;
  readonly callbacks: StandbyClaudeCallbackDelegate;
  readonly ready: Deferred.Deferred<StandbyClaudeOpenedQuery | null>;
  provisionalMcpSessionId: string | undefined;
  opened: StandbyClaudeOpenedQuery | null;
  bootFiber: Fiber.Fiber<void> | null;
  disposeTimer: Fiber.Fiber<void> | null;
  claimed: boolean;
  disposed: boolean;
}

export interface ClaimedStandbyClaude<
  TQuerySession = unknown,
  TProgram = unknown,
  TSelection = unknown,
  TPolicy = unknown,
> {
  readonly nativeSessionId: string;
  readonly provisionalThreadId: ThreadId;
  readonly provisionalMcpSessionId: string;
  readonly callbacks: StandbyClaudeCallbackDelegate;
  readonly opened: StandbyClaudeOpenedQuery<TQuerySession, TProgram, TSelection, TPolicy>;
}

interface RememberedProjectSelection {
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
}

interface PendingClaimProtection {
  readonly cwds: ReadonlySet<string>;
  readonly expiresAtMs: number;
}

let prewarmerScope: Scope.Closeable | undefined;
let prewarmerRunFork: (<A, E>(effect: Effect.Effect<A, E, never>) => Fiber.Fiber<A, E>) | undefined;
let activeSlot: StandbyClaudeSlot | null = null;
let pendingClaim: PendingClaimProtection | null = null;
let slotCounter = 0;
let warmGeneration = 0;

const registeredAdapters = new Map<ProviderInstanceId, RegisteredClaudeDraftPrewarmAdapter>();
const lastSelectionByProject = new Map<ProjectId, RememberedProjectSelection>();
const inFlightWarmCwds = new Map<number, ReadonlySet<string>>();

function normalizePathKey(cwd: string): string {
  return cwd.length > 1 ? cwd.replace(/[/\\]+$/, "") : cwd;
}

function normalizePathList(cwds: string | ReadonlyArray<string>): ReadonlySet<string> {
  const list = typeof cwds === "string" ? [cwds] : cwds;
  const set = new Set<string>();
  for (const cwd of list) {
    if (cwd.length > 0) {
      set.add(normalizePathKey(cwd));
    }
  }
  return set;
}

function activePendingClaim(nowMs = performance.now()): PendingClaimProtection | null {
  if (pendingClaim === null) return null;
  if (nowMs >= pendingClaim.expiresAtMs) {
    pendingClaim = null;
    return null;
  }
  return pendingClaim;
}

function isSlotProtectedByPendingClaim(slot: StandbyClaudeSlot): boolean {
  const active = activePendingClaim();
  return active !== null && active.cwds.has(slot.cwd);
}

/**
 * Protects a just-claimed worktree's standby Claude session from eviction by concurrent draft
 * prewarm hints during the handoff window between `StandbyWorktreePool.claim` and
 * `ClaudeAdapterV2.startTurn -> claimStandby`. Cleared immediately when `claimStandby` runs.
 */
export const protectClaimedCwd = (
  cwds: string | ReadonlyArray<string>,
  ttlMs = DEFAULT_PENDING_CLAIM_TTL_MS,
): void => {
  const normalized = normalizePathList(cwds);
  if (normalized.size === 0) return;
  pendingClaim = {
    cwds: normalized,
    expiresAtMs: performance.now() + Math.max(0, ttlMs),
  };
};

export const clearPendingClaim = (cwd?: string): void => {
  if (pendingClaim === null) return;
  if (cwd === undefined || pendingClaim.cwds.has(normalizePathKey(cwd))) {
    pendingClaim = null;
  }
};

export const isCwdPendingClaim = (cwd: string): boolean => {
  const active = activePendingClaim();
  return active !== null && active.cwds.has(normalizePathKey(cwd));
};

export const hasStandbyForCwd = (cwds: string | ReadonlyArray<string>): boolean => {
  const normalized = normalizePathList(cwds);
  if (normalized.size === 0) return false;
  const slot = activeSlot;
  if (
    slot !== null &&
    !slot.claimed &&
    !slot.disposed &&
    (slot.opened === null || slot.opened.isAlive()) &&
    normalized.has(slot.cwd)
  ) {
    return true;
  }
  for (const inFlight of inFlightWarmCwds.values()) {
    for (const candidate of normalized) {
      if (inFlight.has(candidate)) return true;
    }
  }
  return false;
};

function modelSelectionKeyOf(selection: ModelSelection): string {
  const options =
    selection.options === undefined || selection.options.length === 0
      ? ""
      : JSON.stringify(selection.options);
  return `${selection.instanceId}\u0000${selection.model}\u0000${options}`;
}

function disposeSlotEffect(slot: StandbyClaudeSlot, fromTimer = false): Effect.Effect<void> {
  return Effect.uninterruptible(
    Effect.gen(function* () {
      if (slot.disposed) return;
      slot.disposed = true;
      if (activeSlot === slot) {
        activeSlot = null;
      }
      const timer = slot.disposeTimer;
      slot.disposeTimer = null;
      // Never interrupt the currently executing timer fiber before it finishes disposing the CLI.
      if (!fromTimer && timer !== null) {
        yield* Fiber.interrupt(timer).pipe(Effect.ignore);
      }
      const boot = slot.bootFiber;
      slot.bootFiber = null;
      if (boot !== null) {
        yield* Fiber.interrupt(boot).pipe(Effect.ignore);
      }
      const opened = slot.opened;
      slot.opened = null;
      if (opened !== null) {
        yield* opened.close.pipe(
          Effect.timeoutOption(Duration.millis(STANDBY_DISPOSE_TIMEOUT_MS)),
          Effect.ignore,
        );
      }
      const mcpId = slot.provisionalMcpSessionId;
      slot.provisionalMcpSessionId = undefined;
      if (mcpId !== undefined) {
        yield* McpSessionRegistry.revokeActiveMcpProviderSession(mcpId).pipe(Effect.ignore);
      }
      yield* Deferred.succeed(slot.ready, null).pipe(Effect.ignore);
    }),
  );
}

const scheduleSlotDisposeTimer = Effect.fn("ClaudeDraftPrewarmer.scheduleSlotDisposeTimer")(
  function* (slot: StandbyClaudeSlot, scope: Scope.Closeable) {
    return yield* Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(STANDBY_CLAUDE_IDLE_TTL_MS));
      while (!slot.claimed && !slot.disposed) {
        const protectedClaim = activePendingClaim();
        if (protectedClaim === null || !protectedClaim.cwds.has(slot.cwd)) {
          yield* disposeSlotEffect(slot, true);
          return;
        }
        const remainingMs = Math.max(50, Math.ceil(protectedClaim.expiresAtMs - performance.now()));
        yield* Effect.sleep(Duration.millis(remainingMs));
      }
    }).pipe(Effect.forkIn(scope));
  },
);

/**
 * Binds the global prewarmer's lifecycle to the query runner's server-scoped layer so server
 * shutdown always terminates any standby Claude CLI and leaves 0 orphan processes.
 */
export const attachPrewarmerScope = Effect.fn("ClaudeDraftPrewarmer.attachPrewarmerScope")(
  function* () {
    const scope = yield* Scope.make("sequential");
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    prewarmerScope = scope;
    prewarmerRunFork = runFork;
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* disposeActiveStandby;
        if (prewarmerScope === scope) {
          prewarmerScope = undefined;
          prewarmerRunFork = undefined;
        }
        yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
      }),
    );
  },
);

export const registerAdapter = (adapter: RegisteredClaudeDraftPrewarmAdapter): void => {
  const previous = registeredAdapters.get(adapter.instanceId);
  registeredAdapters.set(adapter.instanceId, adapter);
  if (
    previous !== undefined &&
    previous !== adapter &&
    activeSlot !== null &&
    !activeSlot.claimed &&
    activeSlot.instanceId === adapter.instanceId &&
    prewarmerRunFork !== undefined &&
    prewarmerScope !== undefined
  ) {
    const stale = activeSlot;
    activeSlot = null;
    prewarmerRunFork(disposeSlotEffect(stale).pipe(Effect.forkIn(prewarmerScope)));
  }
};

export const unregisterAdapter = (
  instanceId: ProviderInstanceId,
  adapter?: RegisteredClaudeDraftPrewarmAdapter,
): void => {
  if (adapter !== undefined && registeredAdapters.get(instanceId) !== adapter) return;
  registeredAdapters.delete(instanceId);
};

export const hasRegisteredInstance = (instanceId: ProviderInstanceId): boolean =>
  registeredAdapters.has(instanceId);

export const defaultRegisteredClaudeSelection = (
  runtimeMode: RuntimeMode,
): Effect.Effect<RememberedProjectSelection | null> =>
  Effect.suspend(() => {
    const adapter =
      registeredAdapters.get(DEFAULT_CLAUDE_INSTANCE_ID) ??
      registeredAdapters.values().next().value;
    if (adapter === undefined) return Effect.succeed(null);
    return adapter.defaultModelSelection.pipe(
      Effect.map((modelSelection) =>
        modelSelection === null ? null : { modelSelection, runtimeMode },
      ),
      Effect.orElseSucceed(() => null),
    );
  });

export const rememberClaudeProjectSelection = (input: {
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
}): void => {
  if (!registeredAdapters.has(input.modelSelection.instanceId)) return;
  lastSelectionByProject.delete(input.projectId);
  lastSelectionByProject.set(input.projectId, {
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
  });
  while (lastSelectionByProject.size > MAX_REMEMBERED_PROJECT_SELECTIONS) {
    const oldest = lastSelectionByProject.keys().next().value;
    if (oldest === undefined) break;
    lastSelectionByProject.delete(oldest);
  }
};

export const lastClaudeSelectionForProject = (
  projectId: ProjectId,
): RememberedProjectSelection | undefined => lastSelectionByProject.get(projectId);

/** Immediately disposes the single global standby Claude CLI (if unclaimed). */
export const disposeActiveStandby: Effect.Effect<void> = Effect.suspend(() => {
  pendingClaim = null;
  const slot = activeSlot;
  if (slot === null || slot.claimed) return Effect.void;
  activeSlot = null;
  return disposeSlotEffect(slot);
});

/** Disposes the standby Claude CLI if it belongs to `instanceId` (e.g. on settings reload). */
export const disposeStandbyForInstance = (instanceId: ProviderInstanceId): Effect.Effect<void> =>
  Effect.suspend(() => {
    const slot = activeSlot;
    if (slot === null || slot.claimed || slot.instanceId !== instanceId) return Effect.void;
    activeSlot = null;
    return disposeSlotEffect(slot);
  });

/** Disposes the standby Claude CLI if it is running in `cwd` (before deleting a standby worktree). */
export const disposeStandbyForCwd = (cwd: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    const normalized = normalizePathKey(cwd);
    if (pendingClaim !== null && pendingClaim.cwds.has(normalized)) {
      pendingClaim = null;
    }
    const slot = activeSlot;
    if (slot === null || slot.claimed) return Effect.void;
    if (slot.cwd !== normalized) return Effect.void;
    activeSlot = null;
    return disposeSlotEffect(slot);
  });

/**
 * Triggers a best-effort background warm of at most 1 standby Claude SDK session across the server.
 * Never spawns more than 1 standby at a time; auto-disposes after 20s if unclaimed.
 */
export const triggerWarm = (input: {
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly settings: ServerSettings;
}): void => {
  const scope = prewarmerScope;
  const runFork = prewarmerRunFork;
  const adapter = registeredAdapters.get(input.modelSelection.instanceId);
  if (scope === undefined || runFork === undefined || adapter === undefined) return;
  const rawCwdKey = normalizePathKey(input.cwd);
  // Never evict or interrupt a just-claimed worktree's warm Claude session while its turn starts.
  const initialProtection = activePendingClaim();
  if (initialProtection !== null && !initialProtection.cwds.has(rawCwdKey)) {
    return;
  }
  const myGeneration = ++warmGeneration;
  inFlightWarmCwds.set(myGeneration, new Set([rawCwdKey]));

  runFork(
    Effect.gen(function* () {
      const normalizedCwd = normalizePathKey(
        yield* adapter.normalizeCwd(input.cwd).pipe(Effect.orElseSucceed(() => input.cwd)),
      );
      inFlightWarmCwds.set(myGeneration, new Set([rawCwdKey, normalizedCwd]));
      if (myGeneration !== warmGeneration) return;
      const postNormalizeProtection = activePendingClaim();
      if (postNormalizeProtection !== null && !postNormalizeProtection.cwds.has(normalizedCwd)) {
        return;
      }
      const selectionKey = modelSelectionKeyOf(input.modelSelection);

      // Reuse an already-matching healthy standby and refresh its 20s TTL.
      const existing = activeSlot;
      if (existing !== null && !existing.claimed && !existing.disposed) {
        const alive = existing.opened === null || existing.opened.isAlive();
        if (
          alive &&
          existing.instanceId === input.modelSelection.instanceId &&
          existing.cwd === normalizedCwd &&
          existing.modelSelectionKey === selectionKey &&
          existing.runtimeMode === input.runtimeMode
        ) {
          const prevTimer = existing.disposeTimer;
          if (prevTimer !== null) {
            yield* Fiber.interrupt(prevTimer).pipe(Effect.ignore);
          }
          if (!existing.claimed && !existing.disposed) {
            existing.disposeTimer = yield* scheduleSlotDisposeTimer(existing, scope);
          }
          return;
        }
        if (isSlotProtectedByPendingClaim(existing)) {
          return;
        }
        // Global cap = 1: dispose the previous standby before spawning a replacement.
        yield* disposeSlotEffect(existing);
      }

      if (myGeneration !== warmGeneration) return;
      const mcpCaps = yield* adapter
        .resolveMcpCapabilities({ projectId: input.projectId, settings: input.settings })
        .pipe(Effect.orElseSucceed(() => ({ eligible: false as const })));
      if (!mcpCaps.eligible || myGeneration !== warmGeneration) return;

      const nativeSessionId = yield* adapter.allocateSessionId;
      if (myGeneration !== warmGeneration) return;
      const preInstallProtection = activePendingClaim();
      if (preInstallProtection !== null && !preInstallProtection.cwds.has(normalizedCwd)) {
        return;
      }
      const ready = yield* Deferred.make<StandbyClaudeOpenedQuery | null>();
      const callbacks = makeStandbyClaudeCallbackDelegate();
      const slotId = `standby-claude-${++slotCounter}`;
      // Use nativeSessionId so CLAUDE_CODE_TASK_LIST_ID aligns with adoptClaudeSessionTaskList on resume.
      const provisionalThreadId = ThreadId.make(nativeSessionId);

      const slot: StandbyClaudeSlot = {
        id: slotId,
        instanceId: input.modelSelection.instanceId,
        projectId: input.projectId,
        cwd: normalizedCwd,
        modelSelectionKey: selectionKey,
        runtimeMode: input.runtimeMode,
        nativeSessionId,
        provisionalThreadId,
        callbacks,
        ready,
        provisionalMcpSessionId: undefined,
        opened: null,
        bootFiber: null,
        disposeTimer: null,
        claimed: false,
        disposed: false,
      };

      // Re-check right before installing in case another warm raced us while resolving cwd/caps.
      if (activeSlot !== null && !activeSlot.claimed && !activeSlot.disposed) {
        if (isSlotProtectedByPendingClaim(activeSlot)) {
          return;
        }
        yield* disposeSlotEffect(activeSlot);
      }
      if (myGeneration !== warmGeneration) return;
      activeSlot = slot;

      slot.disposeTimer = yield* scheduleSlotDisposeTimer(slot, scope);

      slot.bootFiber = yield* Effect.gen(function* () {
        let localOpened: StandbyClaudeOpenedQuery | null = null;
        return yield* Effect.gen(function* () {
          const capabilities = new Set<import("../../mcp/McpInvocationContext.ts").McpCapability>([
            "orchestration",
            "worktree",
            "pull-requests",
            "issues",
          ]);
          if (mcpCaps.browserToolsAvailable) capabilities.add("preview");
          if (mcpCaps.deviceToolsAvailable) capabilities.add("device");
          if (mcpCaps.backgroundWaitAvailable) capabilities.add("background-wait");

          const issued = yield* McpSessionRegistry.issueActiveMcpCredential({
            threadId: provisionalThreadId,
            providerInstanceId: input.modelSelection.instanceId,
            projectId: input.projectId,
            browserToolsAvailable: mcpCaps.browserToolsAvailable,
            capabilities,
            subagent: false,
          });
          if (issued === undefined || slot.disposed) {
            if (issued !== undefined) {
              yield* McpSessionRegistry.revokeActiveMcpProviderSession(
                issued.config.providerSessionId,
              ).pipe(Effect.ignore);
            }
            yield* Deferred.succeed(slot.ready, null);
            if (activeSlot === slot) activeSlot = null;
            return;
          }
          slot.provisionalMcpSessionId = issued.config.providerSessionId;

          localOpened = yield* adapter
            .openStandbyQuery({
              projectId: input.projectId,
              cwd: normalizedCwd,
              nativeSessionId,
              provisionalThreadId,
              provisionalMcpConfig: issued.config,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              settings: input.settings,
              callbacks,
            })
            .pipe(Effect.orElseSucceed(() => null));

          if (localOpened === null || slot.disposed || !localOpened.isAlive()) {
            const toClose = localOpened;
            localOpened = null;
            if (toClose !== null) {
              yield* toClose.close.pipe(
                Effect.timeoutOption(Duration.millis(STANDBY_DISPOSE_TIMEOUT_MS)),
                Effect.ignore,
              );
            }
            const mcpId = slot.provisionalMcpSessionId;
            slot.provisionalMcpSessionId = undefined;
            if (mcpId !== undefined) {
              yield* McpSessionRegistry.revokeActiveMcpProviderSession(mcpId).pipe(Effect.ignore);
            }
            yield* Deferred.succeed(slot.ready, null);
            if (activeSlot === slot) activeSlot = null;
            return;
          }

          slot.opened = localOpened;
          yield* Deferred.succeed(slot.ready, localOpened);
        }).pipe(
          Effect.onExit((exit) =>
            exit._tag === "Success" && !slot.disposed
              ? Effect.void
              : Effect.uninterruptible(
                  Effect.gen(function* () {
                    if (!slot.claimed) {
                      const toClose = localOpened ?? slot.opened;
                      localOpened = null;
                      slot.opened = null;
                      if (toClose !== null) {
                        yield* toClose.close.pipe(
                          Effect.timeoutOption(Duration.millis(STANDBY_DISPOSE_TIMEOUT_MS)),
                          Effect.ignore,
                        );
                      }
                      const mcpId = slot.provisionalMcpSessionId;
                      slot.provisionalMcpSessionId = undefined;
                      if (mcpId !== undefined) {
                        yield* McpSessionRegistry.revokeActiveMcpProviderSession(mcpId).pipe(
                          Effect.ignore,
                        );
                      }
                    }
                    yield* Deferred.succeed(slot.ready, null).pipe(Effect.ignore);
                    if (activeSlot === slot) activeSlot = null;
                  }),
                ),
          ),
        );
      }).pipe(Effect.ignore, Effect.forkIn(scope));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlightWarmCwds.delete(myGeneration);
        }),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    ),
  );
};

/**
 * Peeks the pre-allocated `nativeSessionId` of a matching standby (ready or in-flight) so
 * `ensureThread` persists the exact session ID the warm CLI already opened with.
 */
export const peekMatchingNativeSessionId = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
}): string | undefined => {
  const slot = activeSlot;
  if (slot === null || slot.claimed || slot.disposed) return undefined;
  const normalizedCwd = normalizePathKey(input.cwd);
  if (
    slot.instanceId !== input.instanceId ||
    slot.cwd !== normalizedCwd ||
    slot.runtimeMode !== input.runtimeMode
  ) {
    return undefined;
  }
  if (slot.opened !== null && !slot.opened.isAlive()) {
    return undefined;
  }
  return slot.nativeSessionId;
};

/**
 * Atomically claims the matching warm (or in-flight!) standby Claude SDK session.
 * Joins an in-flight boot fiber instead of spawning a second CLI.
 */
export const claimStandby = Effect.fn("ClaudeDraftPrewarmer.claimStandby")(function* <
  TQuerySession,
  TProgram,
  TSelection,
  TPolicy,
>(input: {
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
  readonly nativeSessionId: string;
  /** Allows fresh first turns to match on `(instanceId, cwd, runtimeMode)` and adopt the warm session ID. */
  readonly allowAdoptSessionId?: boolean | undefined;
  readonly matches: (
    opened: StandbyClaudeOpenedQuery<TQuerySession, TProgram, TSelection, TPolicy>,
  ) => boolean;
  readonly mismatchReason?: (
    opened: StandbyClaudeOpenedQuery<TQuerySession, TProgram, TSelection, TPolicy>,
  ) => string | null;
}): Effect.fn.Return<ClaimedStandbyClaude<TQuerySession, TProgram, TSelection, TPolicy> | null> {
  const normalizedCwd = normalizePathKey(input.cwd);
  const recordMiss = (reason: string) =>
    Effect.annotateCurrentSpan({ "standby.hit": false, "standby.missReason": reason }).pipe(
      Effect.as(null),
    );
  const slot = activeSlot;
  if (slot === null) {
    clearPendingClaim(normalizedCwd);
    return yield* recordMiss("no_slot");
  }
  if (slot.claimed) {
    clearPendingClaim(normalizedCwd);
    return yield* recordMiss("already_claimed");
  }
  if (slot.disposed) {
    clearPendingClaim(normalizedCwd);
    return yield* recordMiss("disposed");
  }

  const basicMismatch =
    slot.instanceId !== input.instanceId
      ? "instance_mismatch"
      : slot.cwd !== normalizedCwd
        ? "cwd_mismatch"
        : slot.runtimeMode !== input.runtimeMode
          ? "runtime_mode_mismatch"
          : input.allowAdoptSessionId !== true && slot.nativeSessionId !== input.nativeSessionId
            ? "session_id_mismatch"
            : null;
  if (basicMismatch !== null) {
    const turnOwnsPendingClaim = isCwdPendingClaim(normalizedCwd);
    if (turnOwnsPendingClaim) {
      clearPendingClaim(normalizedCwd);
    }
    // Release an unused standby promptly, unless it belongs to another concurrently launching claim.
    if (
      !isSlotProtectedByPendingClaim(slot) &&
      prewarmerRunFork !== undefined &&
      prewarmerScope !== undefined
    ) {
      activeSlot = null;
      prewarmerRunFork(disposeSlotEffect(slot).pipe(Effect.forkIn(prewarmerScope)));
    }
    return yield* recordMiss(basicMismatch);
  }

  // Atomically transfer ownership out of the standby slot and lift claim protection immediately
  // so subsequent drafts can warm without waiting for any arbitrary cooldown.
  slot.claimed = true;
  activeSlot = null;
  clearPendingClaim(slot.cwd);
  const timer = slot.disposeTimer;
  slot.disposeTimer = null;
  if (timer !== null) {
    yield* Fiber.interrupt(timer).pipe(Effect.ignore);
  }

  const opened = yield* Deferred.await(slot.ready).pipe(
    Effect.onInterrupt(() => disposeSlotEffect(slot)),
  );
  const mcpId = slot.provisionalMcpSessionId;
  const typedOpened = opened as StandbyClaudeOpenedQuery<
    TQuerySession,
    TProgram,
    TSelection,
    TPolicy
  > | null;
  const postBootMismatch =
    typedOpened === null
      ? "boot_returned_null"
      : mcpId === undefined
        ? "missing_mcp_session"
        : !typedOpened.isAlive()
          ? "process_dead"
          : !input.matches(typedOpened)
            ? (input.mismatchReason?.(typedOpened) ?? "compatibility_mismatch")
            : null;
  if (postBootMismatch !== null || typedOpened === null || mcpId === undefined) {
    if (typedOpened !== null) {
      yield* typedOpened.close.pipe(
        Effect.timeoutOption(Duration.millis(STANDBY_DISPOSE_TIMEOUT_MS)),
        Effect.ignore,
      );
    }
    if (mcpId !== undefined) {
      yield* McpSessionRegistry.revokeActiveMcpProviderSession(mcpId).pipe(Effect.ignore);
    }
    return yield* recordMiss(postBootMismatch ?? "compatibility_mismatch");
  }

  yield* Effect.annotateCurrentSpan({
    "standby.hit": true,
    "standby.adoptedSessionId": slot.nativeSessionId !== input.nativeSessionId,
  });
  return {
    nativeSessionId: slot.nativeSessionId,
    provisionalThreadId: slot.provisionalThreadId,
    provisionalMcpSessionId: mcpId,
    callbacks: slot.callbacks,
    opened: typedOpened,
  };
});
