import {
  type EnvironmentId,
  type ThreadId,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsRefreshStatusResponse,
  type VcsStatusResult,
  WS_METHODS,
} from "@t3tools/contracts";
import { applyGitStatusStreamEvent } from "@t3tools/shared/git";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import { createEnvironmentRpcCommand, createEnvironmentSubscriptionAtomFamily } from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  request,
  requestGuarded,
  subscribe,
  subscribeVcsBranch,
  refreshVcsBranch,
  type EnvironmentRpcInput,
} from "../rpc/client.ts";
import { type AtomCommand, followStreamInEnvironment, runAtomCommand } from "./runtime.ts";
import { vcsCommandConcurrency, vcsCommandScheduler } from "./vcsCommandScheduler.ts";
import {
  invalidateCachedVcsRefs,
  invalidateCachedVcsRefsIfChanged,
  recordVcsCwdRepository,
  vcsRefsCacheStateAtom,
  vcsRefsCwdCacheStateAtom,
  vcsRefsEnvironmentCacheStateAtom,
  withVcsRefsPersistenceLock,
} from "./vcsRefInvalidation.ts";

// Share freshness across search and pagination keys, but keep it local to this registry.
const serverRefsRevisionAtom = Atom.family((_key: string) => Atom.make(0).pipe(Atom.keepAlive));

type VcsRefsTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly cwd: string };
};

const OFFLINE_BRANCH_LIST_LIMIT = 100;
const VCS_REFS_IDLE_TTL_MS = 30_000;
const VCS_STATUS_IDLE_TTL_MS = 10_000;
const VCS_REFS_RETRY_SCHEDULE = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

function canUseVcsRefsCache(input: VcsListRefsInput): boolean {
  return (
    input.query === undefined &&
    input.cursor === undefined &&
    input.includeMatchingRemoteRefs === undefined &&
    input.refKind === undefined &&
    input.limit === OFFLINE_BRANCH_LIST_LIMIT
  );
}

const commitVcsRefsRefresh = Effect.fn("CachedVcsRefsState.commitRefresh")(function* (
  registry: AtomRegistry.AtomRegistry,
  cache: Persistence.EnvironmentCacheStore["Service"],
  input: {
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly refs: VcsListRefsResult;
    readonly expectedRevision: number;
    readonly persist: boolean;
  },
) {
  return yield* withVcsRefsPersistenceLock(
    input.environmentId,
    Effect.gen(function* () {
      const envStateAtom = vcsRefsEnvironmentCacheStateAtom(input.environmentId);
      const cwdStateAtom = vcsRefsCwdCacheStateAtom({
        environmentId: input.environmentId,
        cwd: input.cwd,
      });
      const envState = registry.get(envStateAtom);
      const cwdState = registry.get(cwdStateAtom);
      if (envState.revision + cwdState.revision !== input.expectedRevision) {
        return false;
      }
      if (input.persist) {
        let envReadable = envState.persistedCacheReadable;
        let cwdReadable = cwdState.persistedCacheReadable;
        if (!envReadable) {
          envReadable = yield* cache.clearVcsRefs(input.environmentId).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("Could not recover invalidated cached Git refs.").pipe(
                Effect.annotateLogs({
                  environmentId: input.environmentId,
                  cwd: input.cwd,
                  ...safeErrorLogAttributes(error),
                }),
                Effect.as(false),
              ),
            ),
          );
        } else if (!cwdReadable) {
          cwdReadable = yield* cache.removeVcsRefs(input.environmentId, input.cwd).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("Could not recover invalidated cached Git refs.").pipe(
                Effect.annotateLogs({
                  environmentId: input.environmentId,
                  cwd: input.cwd,
                  ...safeErrorLogAttributes(error),
                }),
                Effect.as(false),
              ),
            ),
          );
        }
        yield* cache.saveVcsRefs(input.environmentId, input.cwd, input.refs).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not persist cached Git refs.").pipe(
              Effect.annotateLogs({
                environmentId: input.environmentId,
                cwd: input.cwd,
                ...safeErrorLogAttributes(error),
              }),
            ),
          ),
        );
        if (envReadable !== envState.persistedCacheReadable) {
          registry.update(envStateAtom, (current) =>
            current.revision === envState.revision
              ? { ...current, persistedCacheReadable: envReadable }
              : current,
          );
        }
        if (cwdReadable !== cwdState.persistedCacheReadable) {
          registry.update(cwdStateAtom, (current) =>
            current.revision === cwdState.revision
              ? { ...current, persistedCacheReadable: cwdReadable }
              : current,
          );
        }
      }
      return true;
    }),
  );
});

/**
 * Filtered or paginated lists intentionally stay live-only: treating a
 * partial result as a complete offline list would make branch selection
 * misleading.
 */
export const makeCachedVcsRefsChanges = Effect.fn("CachedVcsRefsState.makeChanges")(function* (
  input: VcsListRefsInput,
  expectedRevision?: number,
  registry?: AtomRegistry.AtomRegistry,
  persistedCacheReadable = true,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const environmentId = supervisor.target.environmentId;
  const useCache = canUseVcsRefsCache(input);
  const cached =
    useCache && persistedCacheReadable
      ? yield* cache.loadVcsRefs(environmentId, input.cwd).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not load cached Git refs.").pipe(
              Effect.annotateLogs({
                environmentId,
                cwd: input.cwd,
                ...safeErrorLogAttributes(error),
              }),
              Effect.as(Option.none<VcsListRefsResult>()),
            ),
          ),
        )
      : Option.none<VcsListRefsResult>();
  if (registry !== undefined && Option.isSome(cached) && cached.value.repositoryId !== undefined) {
    recordVcsCwdRepository(registry, {
      environmentId,
      cwd: input.cwd,
      repositoryId: cached.value.repositoryId,
    });
  }
  const refresh = Effect.fn("CachedVcsRefsState.refresh")(function* () {
    const revisionAtom = serverRefsRevisionAtom(
      `${environmentId.length}:${environmentId}${input.cwd}`,
    );
    const bypassServerSnapshot =
      expectedRevision !== undefined &&
      registry !== undefined &&
      expectedRevision > registry.get(revisionAtom);
    const refs = yield* request(
      WS_METHODS.vcsListRefs,
      bypassServerSnapshot ? { ...input, refresh: true } : input,
    ).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
    if (registry !== undefined && refs.repositoryId !== undefined) {
      recordVcsCwdRepository(registry, {
        environmentId,
        cwd: input.cwd,
        repositoryId: refs.repositoryId,
      });
    }
    const persist = cache.saveVcsRefs(environmentId, input.cwd, refs).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not persist cached Git refs.").pipe(
          Effect.annotateLogs({
            environmentId,
            cwd: input.cwd,
            ...safeErrorLogAttributes(error),
          }),
        ),
      ),
    );
    if (expectedRevision === undefined || registry === undefined) {
      if (useCache) yield* persist;
      return Option.some(refs);
    }
    const committed = yield* commitVcsRefsRefresh(registry, cache, {
      environmentId,
      cwd: input.cwd,
      refs,
      expectedRevision,
      persist: useCache,
    });
    if (committed && bypassServerSnapshot) registry.set(revisionAtom, expectedRevision);
    return committed ? Option.some(refs) : Option.none<VcsListRefsResult>();
  });

  const cachedRefs = Stream.fromEffect(Effect.succeed(cached)).pipe(
    Stream.filterMap((refs) =>
      Option.match(refs, {
        onNone: () => Result.failVoid,
        onSome: Result.succeed,
      }),
    ),
  );
  const refreshedRefs = SubscriptionRef.changes(supervisor.session).pipe(
    Stream.map(Option.getOrNull),
    Stream.changes,
    Stream.switchMap((session) =>
      session === null
        ? Stream.empty
        : Stream.fromEffect(
            refresh().pipe(
              // Session removal can precede switchMap cancelling this refresh.
              Effect.catchTags({ EnvironmentRpcUnavailableError: () => Effect.never }),
              Effect.tapError((error) =>
                Effect.logWarning("Could not refresh Git refs.").pipe(
                  Effect.annotateLogs({
                    environmentId,
                    cwd: input.cwd,
                    ...safeErrorLogAttributes(error),
                  }),
                ),
              ),
            ),
          ).pipe(
            Stream.retry(VCS_REFS_RETRY_SCHEDULE),
            Stream.filterMap((refs) =>
              Option.match(refs, {
                onNone: () => Result.failVoid,
                onSome: Result.succeed,
              }),
            ),
          ),
    ),
  );

  return Stream.concat(cachedRefs, refreshedRefs);
});

function cachedVcsRefsChanges(
  environmentId: EnvironmentId,
  input: VcsListRefsInput,
  expectedRevision: number,
  persistedCacheReadable: boolean,
) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(
      Effect.gen(function* () {
        const registry = yield* AtomRegistry.AtomRegistry;
        return yield* makeCachedVcsRefsChanges(
          input,
          expectedRevision,
          registry,
          persistedCacheReadable,
        );
      }),
    ),
  );
}

// A background fetch moves refs without any client command, so lists already open reload on it.
const reloadRefsWhenRevisionMoves =
  (cwd: string) =>
  <E, R>(statuses: Stream.Stream<VcsStatusResult, E, R>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const registry = yield* AtomRegistry.AtomRegistry;
        const { environmentId } = (yield* EnvironmentSupervisor.EnvironmentSupervisor).target;
        let started = false;
        let seen: number | undefined;
        return statuses.pipe(
          Stream.tap((status) => {
            if (status.repositoryId !== undefined) {
              recordVcsCwdRepository(registry, {
                environmentId,
                cwd,
                repositoryId: status.repositoryId,
              });
            }
            const previous = seen;
            seen = status.refsRevision ?? previous;
            // A status cached before any poll has no revision, so the first one can follow a fetch.
            const moved = started && seen !== previous;
            started = true;
            return moved ? invalidateCachedVcsRefs(registry, { environmentId, cwd }) : Effect.void;
          }),
        );
      }),
    );

export function createVcsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  /**
   * One flat family on purpose: families hold entries via WeakRef, so a nested
   * per-environment family can be collected between lookups, dropping every
   * cached page atom and collapsing paginated ref lists mid-scroll.
   */
  const listRefsFamily = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, VcsListRefsInput];
    return runtime
      .atom((get) => {
        const state = get(vcsRefsCacheStateAtom({ environmentId, cwd: input.cwd }));
        return cachedVcsRefsChanges(
          environmentId,
          input,
          state.revision,
          state.persistedCacheReadable,
        );
      })
      .pipe(
        Atom.setIdleTTL(VCS_REFS_IDLE_TTL_MS),
        Atom.withLabel(`environment-data:vcs:list-refs:${key}`),
      );
  });
  const listRefs = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: VcsListRefsInput;
  }) => listRefsFamily(JSON.stringify([target.environmentId, target.input]));
  const invalidateRefs = (target: VcsRefsTarget, registry: AtomRegistry.AtomRegistry) =>
    invalidateCachedVcsRefs(registry, {
      environmentId: target.environmentId,
      cwd: target.input.cwd,
    });

  const refreshStatusChangedRefs = {
    onStart: (target: VcsRefsTarget, registry: AtomRegistry.AtomRegistry) =>
      registry.get(
        vcsRefsCacheStateAtom({ environmentId: target.environmentId, cwd: target.input.cwd }),
      ).revision,
    onSuccess: (
      target: VcsRefsTarget,
      registry: AtomRegistry.AtomRegistry,
      result: VcsRefreshStatusResponse,
      startedAtRevision: number | undefined,
    ) =>
      invalidateCachedVcsRefsIfChanged(
        registry,
        { environmentId: target.environmentId, cwd: target.input.cwd },
        result.refsDigest,
        startedAtRevision,
      ),
  };
  // A failed remote refresh may have fetched refs before failing; a local-only read cannot.
  const refreshStatusInvalidation = {
    ...refreshStatusChangedRefs,
    onSettled: (
      target: VcsRefsTarget,
      registry: AtomRegistry.AtomRegistry,
      exit: Exit.Exit<VcsRefreshStatusResponse, unknown>,
    ) => (Exit.isSuccess(exit) ? Effect.void : invalidateRefs(target, registry)),
  };

  type StatusMode = "local:slim" | "full:slim" | "local:files" | "full:files";
  const encodeStatusMode = (includeRemote: boolean, includeFiles: boolean): StatusMode =>
    `${includeRemote ? "full" : "local"}:${includeFiles ? "files" : "slim"}`;
  const decodeStatusMode = (mode: StatusMode) => ({
    includeRemote: mode.startsWith("full:"),
    includeFiles: mode.endsWith(":files"),
  });
  const isStatusModeUpgrade = (current: StatusMode, next: StatusMode): boolean => {
    const curr = decodeStatusMode(current);
    const nxt = decodeStatusMode(next);
    return (nxt.includeRemote && !curr.includeRemote) || (nxt.includeFiles && !curr.includeFiles);
  };
  const statusKey = (environmentId: EnvironmentId, cwd: string) =>
    JSON.stringify([environmentId, cwd]);
  type StatusModeState = {
    readers: number;
    remote: number;
    files: number;
    reconcileScheduled: boolean;
    readonly desiredMode: SubscriptionRef.SubscriptionRef<StatusMode>;
  };
  const statusModes = new WeakMap<AtomRegistry.AtomRegistry, Map<string, StatusModeState>>();
  const statusModeFor = (registry: AtomRegistry.AtomRegistry, key: string): StatusModeState => {
    let byKey = statusModes.get(registry);
    if (byKey === undefined) {
      byKey = new Map();
      statusModes.set(registry, byKey);
    }
    let state = byKey.get(key);
    if (state === undefined) {
      state = {
        readers: 0,
        remote: 0,
        files: 0,
        reconcileScheduled: false,
        desiredMode: Effect.runSync(SubscriptionRef.make<StatusMode>("local:slim")),
      };
      byKey.set(key, state);
    }
    return state;
  };
  const reconcileStatusMode = (state: StatusModeState) => {
    // Keep the idle stream's current mode once all readers unmount so idle TTL never opens a new stream.
    if (state.readers === 0) return;
    Effect.runSync(
      SubscriptionRef.set(state.desiredMode, encodeStatusMode(state.remote > 0, state.files > 0)),
    );
  };
  const adjustStatusReader = (
    registry: AtomRegistry.AtomRegistry,
    key: string,
    mode: StatusMode,
    delta: 1 | -1,
  ) => {
    const state = statusModeFor(registry, key);
    const { includeRemote, includeFiles } = decodeStatusMode(mode);
    state.readers = Math.max(0, state.readers + delta);
    if (includeRemote) state.remote = Math.max(0, state.remote + delta);
    if (includeFiles) state.files = Math.max(0, state.files + delta);
    if (delta === 1) {
      const currentMode = Effect.runSync(SubscriptionRef.get(state.desiredMode));
      const current = decodeStatusMode(currentMode);
      const upgraded = encodeStatusMode(
        current.includeRemote || state.remote > 0,
        current.includeFiles || state.files > 0,
      );
      const exact = encodeStatusMode(state.remote > 0, state.files > 0);
      if (upgraded !== currentMode) {
        Effect.runSync(SubscriptionRef.set(state.desiredMode, upgraded));
      }
      if (upgraded === exact) return;
    }
    if (state.reconcileScheduled) return;
    state.reconcileScheduled = true;
    // Defer downgrade/cleanup reconciliation so simultaneous unmounts see all counts at zero.
    registry.schedulerAsync.makeDispatcher().scheduleTask(() => {
      state.reconcileScheduled = false;
      reconcileStatusMode(state);
    }, 0);
  };
  // One shared stream per checkout; switching remote/files modes cancels the outgoing feed immediately while keeping the last value.
  const statusStream = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:vcs:status",
    idleTtlMs: VCS_STATUS_IDLE_TTL_MS,
    subscribe: ({ cwd }: { readonly cwd: string }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const registry = yield* AtomRegistry.AtomRegistry;
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const key = statusKey(supervisor.target.environmentId, cwd);
          const state = statusModeFor(registry, key);
          let lastEmittedMode: StatusMode | undefined;
          return SubscriptionRef.changes(state.desiredMode).pipe(
            Stream.changes,
            Stream.switchMap((desired) => {
              if (lastEmittedMode === undefined || isStatusModeUpgrade(lastEmittedMode, desired)) {
                lastEmittedMode = desired;
                return Stream.succeed(desired);
              }
              if (desired === lastEmittedMode) {
                return Stream.empty;
              }
              // Defer pure downgrades across transient unmounts so readers remounting quickly
              // reuse the higher-mode stream without triggering a full server status reload.
              return Stream.fromEffect(Effect.sleep(VCS_STATUS_IDLE_TTL_MS)).pipe(
                Stream.flatMap(() => {
                  if (state.readers === 0) return Stream.empty;
                  lastEmittedMode = desired;
                  return Stream.succeed(desired);
                }),
              );
            }),
            Stream.changes,
            Stream.switchMap((mode) => {
              const { includeRemote, includeFiles } = decodeStatusMode(mode);
              return subscribe(WS_METHODS.subscribeVcsStatus, {
                cwd,
                ...(includeRemote ? {} : { includeRemote: false }),
                omitWorkingTreeFiles: !includeFiles,
              });
            }),
            Stream.mapAccum(
              () => null as VcsStatusResult | null,
              (current, event) => {
                const next = applyGitStatusStreamEvent(current, event);
                return [next, [next]] as const;
              },
            ),
            reloadRefsWhenRevisionMoves(cwd),
            Stream.ensuring(
              Effect.sync(() => {
                if (state.readers === 0) {
                  statusModes.get(registry)?.delete(key);
                }
              }),
            ),
          );
        }),
      ),
  });
  const statusPresence = Atom.family((presenceKey: string) => {
    const [mode, key] = JSON.parse(presenceKey) as [StatusMode, string];
    return Atom.make((get) => {
      adjustStatusReader(get.registry, key, mode, 1);
      get.addFinalizer(() => adjustStatusReader(get.registry, key, mode, -1));
      return true;
    }).pipe(Atom.withLabel(`environment-data:vcs:status-presence:${presenceKey}`));
  });
  const statusReader = Atom.family((presenceKey: string) => {
    const [, key] = JSON.parse(presenceKey) as [StatusMode, string];
    const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
    const stream = statusStream({ environmentId, input: { cwd } });
    return Atom.transform(
      stream,
      (get) => {
        get(statusPresence(presenceKey));
        return get(stream);
      },
      { initialValueTarget: stream },
    ).pipe(Atom.withLabel(`environment-data:vcs:status:${presenceKey}`));
  });

  return {
    listRefs,
    // An uncached read for decisions that must match the repository now, not
    // the persisted list a picker renders from.
    readRefs: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:read-refs",
      tag: WS_METHODS.vcsListRefs,
    }),
    branch: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:vcs:branch",
      idleTtlMs: VCS_STATUS_IDLE_TTL_MS,
      subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.subscribeVcsBranch>) =>
        subscribeVcsBranch(input),
    }),
    refreshBranch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:refresh-branch",
      tag: WS_METHODS.vcsRefreshBranch,
      execute: refreshVcsBranch,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
    }),
    status: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeVcsStatus>;
    }) => {
      const key = statusKey(target.environmentId, target.input.cwd);
      const mode = encodeStatusMode(
        target.input.includeRemote !== false,
        target.input.omitWorkingTreeFiles === false,
      );
      return statusReader(JSON.stringify([mode, key]));
    },
    pull: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:pull",
      tag: WS_METHODS.vcsPull,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    refreshStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:refresh-status",
      tag: WS_METHODS.vcsRefreshStatus,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      ...refreshStatusInvalidation,
    }),
    // Outside the serial queue: it only reads status, and a checkout picked right after opening
    // the picker must not wait behind that read.
    refreshLocalStatusForPicker: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:refresh-local-status-for-picker",
      tag: WS_METHODS.vcsRefreshStatus,
      execute: (input: { readonly cwd: string; readonly omitResult?: boolean }) =>
        requestGuarded(WS_METHODS.vcsRefreshStatus, {
          cwd: input.cwd,
          localOnly: true,
          omitResult: input.omitResult ?? true,
        }),
      ...refreshStatusChangedRefs,
    }),
    createWorktree: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:create-worktree",
      tag: WS_METHODS.vcsCreateWorktree,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    worktreeSetup: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:vcs:worktree-setup",
      subscribe: ({ threadId }: { readonly threadId: ThreadId }) =>
        subscribe(WS_METHODS.subscribeWorktreeSetup, { threadId, includeProjectCheck: true }),
      idleTtlMs: VCS_STATUS_IDLE_TTL_MS,
    }),
    cancelWorktreeSetup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:cancel-worktree-setup",
      tag: WS_METHODS.worktreeSetupCancel,
    }),
    removeWorktree: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:remove-worktree",
      tag: WS_METHODS.vcsRemoveWorktree,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    createRef: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:create-ref",
      tag: WS_METHODS.vcsCreateRef,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    switchRef: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:switch-ref",
      tag: WS_METHODS.vcsSwitchRef,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    init: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:init",
      tag: WS_METHODS.vcsInit,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
  };
}

export * from "./gitActions.ts";
export * from "./vcsAction.ts";
export * from "./vcsRef.ts";
export * from "./vcsStatusRevalidation.ts";

/**
 * Whether a ref with exactly this name exists in the checkout, for a base branch a draft carries
 * to another machine. Null when the machine could not answer.
 */
export async function readRefExists<E>(
  registry: AtomRegistry.AtomRegistry,
  readRefs: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: VcsListRefsInput },
    VcsListRefsResult,
    E
  >,
  target: { readonly environmentId: EnvironmentId; readonly cwd: string; readonly name: string },
): Promise<boolean | null> {
  const signal = AbortSignal.timeout(5_000);
  let cursor: number | undefined;
  do {
    const page = await runAtomCommand(
      registry,
      readRefs,
      {
        environmentId: target.environmentId,
        input: {
          cwd: target.cwd,
          query: target.name.slice(0, 256),
          includeMatchingRemoteRefs: true,
          // Only a refresh confirms a ref created outside T3 Code since the last listing.
          refresh: cursor === undefined,
          ...(cursor === undefined ? {} : { cursor }),
        },
      },
      { signal, reportFailure: false },
    );
    if (page._tag !== "Success") return null;
    if (page.value.refs.some((ref) => ref.name === target.name)) return true;
    cursor = page.value.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return false;
}
