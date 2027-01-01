import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  VcsListRefsInput,
  VcsListRefsResult,
  VcsRefreshStatusResponse,
  VcsStatusResult,
  VcsStatusSubscriptionInput,
} from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { parseWorktreeBaseRef, trackedRepositoryBranch } from "@t3tools/shared/git";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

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
  type EnvironmentRpcFailure,
  type EnvironmentRpcInput,
} from "../rpc/client.ts";
import { type AtomCommand, followStreamInEnvironment, runAtomCommand } from "./runtime.ts";
import { resolveDefaultWorktreeBaseBranch } from "./vcsRef.ts";
import { vcsCommandConcurrency, vcsCommandScheduler } from "./vcsCommandScheduler.ts";
import {
  invalidateCachedVcsRefs,
  invalidateCachedVcsRefsIfChanged,
  vcsRefsCacheStateAtom,
  withVcsRefsPersistenceLock,
} from "./vcsRefInvalidation.ts";
import * as VcsStatuses from "./vcsStatuses.ts";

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
      const stateAtom = vcsRefsCacheStateAtom({ environmentId: input.environmentId });
      const state = registry.get(stateAtom);
      if (state.revision !== input.expectedRevision) {
        return false;
      }
      let persistedCacheReadable = state.persistedCacheReadable;
      if (input.persist) {
        if (!persistedCacheReadable) {
          persistedCacheReadable = yield* cache.clearVcsRefs(input.environmentId).pipe(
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
        if (persistedCacheReadable !== state.persistedCacheReadable) {
          registry.update(stateAtom, (current) =>
            current.revision === input.expectedRevision
              ? { ...current, persistedCacheReadable }
              : current,
          );
        }
      }
      return true;
    }),
  );
});

type VcsListRefsFailure = EnvironmentRpcFailure<typeof WS_METHODS.vcsListRefs>;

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
  onRefreshFailure?: (error: VcsListRefsFailure) => Effect.Effect<void>,
  beforeCachedRefresh: Effect.Effect<void> = Effect.void,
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
  const refresh = Effect.fn("CachedVcsRefsState.refresh")(function* () {
    if (Option.isSome(cached)) yield* beforeCachedRefresh;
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
                  Effect.andThen(onRefreshFailure?.(error) ?? Effect.void),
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
  onRefreshFailure: ((error: VcsListRefsFailure) => Effect.Effect<void>) | undefined,
  beforeCachedRefresh: Effect.Effect<void> | undefined,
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
          onRefreshFailure,
          beforeCachedRefresh,
        );
      }),
    ),
  );
}

// A background fetch moves refs without any client command, so lists already open reload on it.
const reloadRefsWhenRevisionMoves =
  (environmentId: EnvironmentId, cwd: string) =>
  <E, R>(statuses: Stream.Stream<VcsStatusResult, E, R>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const registry = yield* AtomRegistry.AtomRegistry;
        let started = false;
        let seen: number | undefined;
        return statuses.pipe(
          Stream.tap((status) => {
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
  runtime: Atom.AtomRuntime<
    EnvironmentRegistry | Persistence.EnvironmentCacheStore | VcsStatuses.VcsStatuses | R,
    E
  >,
  options?: {
    /** Holds back a refresh of refs that already show from the cache. */
    readonly beforeCachedRefresh?: Effect.Effect<void>;
  },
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
        const state = get(vcsRefsCacheStateAtom({ environmentId }));
        return cachedVcsRefsChanges(
          environmentId,
          input,
          state.revision,
          state.persistedCacheReadable,
          // Stream.retry catches typed errors forever, so surface each failure on the atom while retrying.
          (error) =>
            Effect.sync(() =>
              get.setSelf(
                AsyncResult.failureWithPrevious(Cause.fail(error), {
                  previous:
                    get.self<AsyncResult.AsyncResult<VcsListRefsResult, VcsListRefsFailure>>(),
                }),
              ),
            ),
          options?.beforeCachedRefresh,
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
  // One shared stream per checkout, so a reader in another mode shows its last status at once.
  const checkoutStatus = Atom.family((key: string) => {
    const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
    return runtime
      .atom(
        Stream.unwrap(
          Effect.map(VcsStatuses.VcsStatuses, (statuses) =>
            statuses
              .checkout({ environmentId, cwd })
              .pipe(reloadRefsWhenRevisionMoves(environmentId, cwd)),
          ),
        ),
      )
      .pipe(
        // Keeps the shown status for a remount; the service keeps the subscription as long again.
        Atom.setIdleTTL(VCS_STATUS_IDLE_TTL_MS),
        Atom.withLabel(`environment-data:vcs:status:${key}`),
      );
  });
  // No idle TTL: a reader's mode leaves the subscription as soon as it unmounts.
  const statusPresence = Atom.family((presenceKey: string) => {
    const [target] = JSON.parse(presenceKey) as [VcsStatuses.VcsStatusTarget];
    return runtime
      .atom(Effect.flatMap(VcsStatuses.VcsStatuses, (statuses) => statuses.retain(target)))
      .pipe(Atom.withLabel(`environment-data:vcs:status-presence:${presenceKey}`));
  });
  const statusReader = Atom.family((presenceKey: string) => {
    const [{ environmentId, cwd }] = JSON.parse(presenceKey) as [VcsStatuses.VcsStatusTarget];
    const stream = checkoutStatus(JSON.stringify([environmentId, cwd]));
    return Atom.transform(
      stream,
      (get) => {
        get(statusPresence(presenceKey));
        return get(stream);
      },
      { initialValueTarget: stream },
    ).pipe(Atom.withLabel(`environment-data:vcs:status-reader:${presenceKey}`));
  });
  const invalidateRefs = (target: VcsRefsTarget, registry: AtomRegistry.AtomRegistry) =>
    invalidateCachedVcsRefs(registry, {
      environmentId: target.environmentId,
      cwd: target.input.cwd,
    });

  const refreshStatusChangedRefs = {
    onStart: (target: VcsRefsTarget, registry: AtomRegistry.AtomRegistry) =>
      registry.get(vcsRefsCacheStateAtom(target)).revision,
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
      readonly input: VcsStatusSubscriptionInput;
    }) => {
      const includeRemote = target.input.includeRemote !== false;
      const includeFiles = target.input.omitWorkingTreeFiles === false;
      const reader: VcsStatuses.VcsStatusTarget = {
        environmentId: target.environmentId,
        cwd: target.input.cwd,
        ...(includeRemote ? {} : { includeRemote: false }),
        ...(includeFiles ? { omitWorkingTreeFiles: false } : {}),
      };
      return statusReader(JSON.stringify([reader]));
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
    createWorktreeAhead: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:create-worktree-ahead",
      tag: WS_METHODS.vcsCreateWorktree,
      concurrency: { mode: "singleFlight", key: (target) => JSON.stringify(target) },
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
export { type VcsStatusError, type VcsStatusTarget } from "./vcsStatuses.ts";
export * as VcsStatuses from "./vcsStatuses.ts";

/**
 * Whether the checkout has the named ref, for a base branch a draft carries to another machine.
 * Null when the machine could not answer, or has no branch to replace it with. A remote start can
 * also fetch a branch the checkout hasn't seen, so that case is null too and left to the server.
 */
export async function readRefExists<E>(
  registry: AtomRegistry.AtomRegistry,
  readRefs: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: VcsListRefsInput },
    VcsListRefsResult,
    E
  >,
  target: {
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly name: string;
    readonly startFromOrigin?: boolean;
    /** Null while the server's default selection isn't known to the client. */
    readonly selectedRepositories?: ReadonlyArray<string> | null;
  },
): Promise<boolean | null> {
  const signal = AbortSignal.timeout(5_000);
  const base = parseWorktreeBaseRef(target.name);
  for (const cwd of [target.cwd, ...(target.selectedRepositories ?? [])]) {
    const tracked = cwd !== target.cwd;
    const name = tracked ? trackedRepositoryBranch(target.name) : base.name;
    let cursor: number | undefined;
    do {
      const page = await runAtomCommand(
        registry,
        readRefs,
        {
          environmentId: target.environmentId,
          input: {
            cwd,
            query: name.slice(0, 256),
            includeMatchingRemoteRefs: true,
            // Only a refresh confirms a ref created outside T3 Code since the last listing.
            refresh: cursor === undefined,
            ...(cursor === undefined ? {} : { cursor }),
          },
        },
        { signal, reportFailure: false },
      );
      if (page._tag !== "Success") return null;
      if (
        page.value.refs.some((ref) => {
          if (tracked) return ref.name === (ref.isRemote ? `origin/${name}` : name);
          const kind = ref.isRemote ? "remote" : "local";
          return ref.name === name && (base.kind === "short" || base.kind === kind);
        })
      )
        return true;
      if (target.startFromOrigin && page.value.hasPrimaryRemote) return null;
      cursor = page.value.nextCursor ?? undefined;
    } while (cursor !== undefined);
  }
  if (target.selectedRepositories === null) return null;
  const { environmentId, cwd } = target;
  const defaults = await runAtomCommand(
    registry,
    readRefs,
    { environmentId, input: { cwd, limit: 2 } },
    { signal, reportFailure: false },
  );
  if (defaults._tag !== "Success") return null;
  return !defaults.value.isRepo || resolveDefaultWorktreeBaseBranch(defaults.value.refs) !== null
    ? false
    : null;
}

/** Call on each edit of a draft that will start in a new worktree, so it is ready on send. */
export function createWorktreeWhileTyping(
  registry: AtomRegistry.AtomRegistry,
  vcs: Pick<ReturnType<typeof createVcsEnvironmentAtoms>, "createWorktreeAhead">,
  config: Pick<ServerConfig, "environment" | "settings"> | null | undefined,
  project: { environmentId: EnvironmentId; workspaceRoot: string } | null | undefined,
  refName: string | null | undefined,
  startFromOrigin: boolean,
): void {
  const on =
    config?.settings.fastWorktreeCheckout && config.environment.capabilities.createWorktreeAhead;
  if (!on || !project || !refName) return;
  const input = { cwd: project.workspaceRoot, refName, startFromOrigin, path: null, ahead: true };
  const target = { environmentId: project.environmentId, input };
  void runAtomCommand(registry, vcs.createWorktreeAhead, target, { reportFailure: false });
}
