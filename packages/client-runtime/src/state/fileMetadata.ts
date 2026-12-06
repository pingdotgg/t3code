import { msg } from "gt-i18n";
import {
  FILESYSTEM_METADATA_BATCH_LIMIT,
  type EnvironmentId,
  type FilesystemEntryMetadata,
  type ProjectEntry,
  WS_METHODS,
} from "@t3tools/contracts";
import { normalizeFileMetadataPath, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionAttemptError } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { translatableMessage } from "../errors/translatable.ts";
import {
  request,
  type EnvironmentRpcFailure,
  EnvironmentRpcUnavailableError,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { environmentConnectionAtom } from "./runtime.ts";

const METADATA_STALE_TIME_MS = 5 * 60_000;
const METADATA_MISS_TTL_MS = 60_000;
const METADATA_CACHE_LIMIT = 4096;

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

interface CachedMetadata {
  readonly value: FilesystemEntryMetadata | null;
  readonly expires: number;
}

interface FileMetadataInput {
  readonly path: string;
}

type FileMetadataError<ER> =
  | EnvironmentRpcFailure<typeof WS_METHODS.filesystemGetMetadata>
  | EnvironmentRpcUnavailableError
  | ConnectionAttemptError
  | EnvironmentRegistry.EnvironmentNotRegisteredError
  | ER;

type FileMetadataResult<ER> = AsyncResult.AsyncResult<
  FilesystemEntryMetadata | null,
  FileMetadataError<ER>
>;

interface SlotState {
  readonly token: number;
}

interface FailureEntry<ER> {
  readonly session: RpcSession;
  readonly result: FileMetadataResult<ER>;
  readonly token: number;
}

interface EnvironmentBatchState {
  readonly pending: Set<string>;
  pendingSession: RpcSession | null;
  flushScheduled: boolean;
  readonly mountedNullExpires: Map<string, number>;
  nullExpiryFiber: Fiber.Fiber<void> | null;
  lastContext: Context.Context<never> | null;
}

function unavailableError(
  environmentId: EnvironmentId,
  phase: "available" | "offline" | "blocked",
) {
  return new EnvironmentRpcUnavailableError({
    environmentId,
    ...translatableMessage(
      phase === "offline"
        ? msg`Environment ${{ environmentId }} is offline.`
        : phase === "blocked"
          ? msg`Environment ${{ environmentId }} is blocked.`
          : msg`Environment ${{ environmentId }} is not connected.`,
    ),
  });
}

function readCurrentTimeMillis(context: Context.Context<never> | null): number {
  const clock = context === null ? Option.none() : Context.getOption(context, Clock.Clock);
  return Option.isSome(clock)
    ? clock.value.currentTimeMillisUnsafe()
    : Effect.runSync(Clock.currentTimeMillis);
}

export function createFileMetadataAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const cache = new WeakMap<RpcSession, Map<string, CachedMetadata>>();
  const invalidationVersions = new WeakMap<RpcSession, number>();
  const inFlight = new WeakMap<RpcSession, Map<string, Set<{ valid: boolean }>>>();
  const batchStates = new WeakMap<
    AtomRegistry.AtomRegistry,
    Map<EnvironmentId, EnvironmentBatchState>
  >();
  const failures = new WeakMap<AtomRegistry.AtomRegistry, Map<string, FailureEntry<E>>>();
  let nextSlotToken = 0;

  const initialSlot: SlotState = { token: 0 };

  const slotFamily = Atom.family((key: string) =>
    Atom.make<SlotState>(initialSlot).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`file-metadata-slot:${key}`),
    ),
  );
  const slotKey = (environmentId: EnvironmentId, normalizedPath: string) =>
    JSON.stringify([environmentId, normalizedPath]);

  const failuresFor = (registry: AtomRegistry.AtomRegistry) => {
    let map = failures.get(registry);
    if (map === undefined) {
      map = new Map();
      failures.set(registry, map);
    }
    return map;
  };

  const batchStateFor = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ): EnvironmentBatchState => {
    let byEnv = batchStates.get(registry);
    if (byEnv === undefined) {
      byEnv = new Map();
      batchStates.set(registry, byEnv);
    }
    let state = byEnv.get(environmentId);
    if (state === undefined) {
      state = {
        pending: new Set(),
        pendingSession: null,
        flushScheduled: false,
        mountedNullExpires: new Map(),
        nullExpiryFiber: null,
        lastContext: null,
      };
      byEnv.set(environmentId, state);
    }
    return state;
  };

  const knownEntry = (session: RpcSession, path: string, now: number) => {
    const key = normalizeFileMetadataPath(path);
    const cached = cache.get(session)?.get(key);
    return cached && cached.expires > now ? cached : undefined;
  };

  const remember = (
    session: RpcSession,
    path: string,
    value: FilesystemEntryMetadata | null,
    now: number,
  ) => {
    let entries = cache.get(session);
    if (!entries) {
      entries = new Map();
      cache.set(session, entries);
    }
    const key = normalizeFileMetadataPath(path);
    entries.delete(key);
    const ttl = value === null ? METADATA_MISS_TTL_MS : METADATA_STALE_TIME_MS;
    entries.set(key, { value, expires: now + ttl });
    if (entries.size > METADATA_CACHE_LIMIT) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
  };

  const refreshPath = (
    environmentId: EnvironmentId,
    path: string,
    registry: AtomRegistry.AtomRegistry,
  ) => {
    const key = slotKey(environmentId, normalizeFileMetadataPath(path));
    failures.get(registry)?.delete(key);
    registry.set(slotFamily(key), { token: ++nextSlotToken });
  };

  const rescheduleNullExpiryTimer = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    state: EnvironmentBatchState,
    now: number,
  ) => {
    if (state.nullExpiryFiber !== null) {
      Effect.runFork(Fiber.interrupt(state.nullExpiryFiber));
      state.nullExpiryFiber = null;
    }
    if (state.mountedNullExpires.size === 0 || state.lastContext === null) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const expires of state.mountedNullExpires.values()) {
      if (expires < earliest) earliest = expires;
    }
    const delay = Math.max(0, earliest - now);
    const context = state.lastContext;
    const fiber = Effect.runForkWith(context)(
      Effect.sleep(delay).pipe(
        Effect.andThen(Clock.currentTimeMillis),
        Effect.flatMap((currentNow) =>
          Effect.sync(() => {
            if (state.nullExpiryFiber !== fiber) return;
            state.nullExpiryFiber = null;
            const expired: string[] = [];
            for (const [path, expires] of state.mountedNullExpires) {
              if (expires <= currentNow) expired.push(path);
            }
            if (expired.length > 0) {
              Atom.batch(() => {
                for (const path of expired) {
                  state.mountedNullExpires.delete(path);
                  refreshPath(environmentId, path, registry);
                }
              });
            }
            rescheduleNullExpiryTimer(registry, environmentId, state, currentNow);
          }),
        ),
      ),
    );
    state.nullExpiryFiber = fiber;
  };

  const runBatch = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    session: RpcSession,
    allPaths: ReadonlyArray<string>,
    context: Context.Context<EnvironmentRegistry.EnvironmentRegistry | R>,
  ) => {
    const publishFailure = (paths: ReadonlyArray<string>, cause: Cause.Cause<unknown>) => {
      const result = AsyncResult.failure<FilesystemEntryMetadata | null, FileMetadataError<E>>(
        cause as Cause.Cause<FileMetadataError<E>>,
      );
      const registryFailures = failuresFor(registry);
      Atom.batch(() => {
        for (const path of paths) {
          const key = slotKey(environmentId, path);
          const token = ++nextSlotToken;
          registryFailures.set(key, { session, result, token });
          registry.set(slotFamily(key), { token });
        }
      });
    };
    const flushEffect = Effect.gen(function* () {
      const envRegistry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const runChunk = (chunkPaths: ReadonlyArray<string>) =>
        envRegistry.run(
          environmentId,
          Effect.gen(function* () {
            const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
            let pending = [...chunkPaths];
            while (pending.length > 0) {
              const currentSession = yield* SubscriptionRef.get(supervisor.session);
              if (Option.isNone(currentSession) || currentSession.value !== session) return;

              let requests = inFlight.get(session);
              if (!requests) {
                requests = new Map();
                inFlight.set(session, requests);
              }
              const tokens = new Map(pending.map((path) => [path, { valid: true }]));
              for (const [path, token] of tokens) {
                let active = requests.get(path);
                if (!active) requests.set(path, (active = new Set()));
                active.add(token);
              }
              const activeRequests = requests;
              const batchExit = yield* request(WS_METHODS.filesystemGetMetadata, {
                paths: pending,
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    for (const [path, token] of tokens) {
                      const active = activeRequests.get(path);
                      active?.delete(token);
                      if (active?.size === 0) activeRequests.delete(path);
                    }
                  }),
                ),
                Effect.exit,
              );

              if (Exit.isFailure(batchExit)) {
                const squashed = Cause.squash(batchExit.cause);
                const latestSession = yield* SubscriptionRef.get(supervisor.session);
                if (
                  isEnvironmentRpcUnavailable(squashed) &&
                  (Option.isNone(latestSession) || latestSession.value !== session)
                ) {
                  return;
                }
                publishFailure(pending, batchExit.cause);
                return;
              }

              const now = yield* Clock.currentTimeMillis;
              const entries = batchExit.value.entries;
              const settled: string[] = [];
              const retry: string[] = [];
              for (let index = 0; index < pending.length; index++) {
                const path = pending[index]!;
                // Retry only paths invalidated during this request. Never retain the
                // old response or complete a waiting chip with pre-write metadata.
                if (!tokens.get(path)!.valid) {
                  retry.push(path);
                  continue;
                }
                const value = entries[index] ?? null;
                remember(session, path, value, now);
                settled.push(path);
              }
              if (settled.length > 0) {
                const registryFailures = failures.get(registry);
                Atom.batch(() => {
                  for (const path of settled) {
                    const key = slotKey(environmentId, path);
                    registryFailures?.delete(key);
                    registry.set(slotFamily(key), { token: ++nextSlotToken });
                  }
                });
              }
              pending = retry;
            }
          }),
        );

      for (let offset = 0; offset < allPaths.length; offset += FILESYSTEM_METADATA_BATCH_LIMIT) {
        const chunk = allPaths.slice(offset, offset + FILESYSTEM_METADATA_BATCH_LIMIT);
        // Failures before the request (e.g. the environment was removed) must still settle reads.
        yield* runChunk(chunk).pipe(
          Effect.catchCause((cause) => Effect.sync(() => publishFailure(chunk, cause))),
        );
      }
    });

    Effect.runForkWith(context)(flushEffect);
  };

  const hasValidInFlight = (session: RpcSession, normalizedPath: string): boolean => {
    const active = inFlight.get(session)?.get(normalizedPath);
    if (active === undefined) return false;
    for (const token of active) {
      if (token.valid) return true;
    }
    return false;
  };

  const enqueuePath = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    session: RpcSession,
    normalizedPath: string,
    context: Context.Context<EnvironmentRegistry.EnvironmentRegistry | R>,
    force = false,
  ) => {
    if (!force && hasValidInFlight(session, normalizedPath)) return;
    const state = batchStateFor(registry, environmentId);
    if (state.pendingSession !== session) {
      state.pending.clear();
      state.pendingSession = session;
    }
    state.pending.add(normalizedPath);
    if (state.flushScheduled) return;
    state.flushScheduled = true;
    queueMicrotask(() => {
      state.flushScheduled = false;
      // A reconnect may have replaced the session after this flush was scheduled.
      const pendingSession = state.pendingSession;
      if (state.pending.size === 0 || pendingSession === null) return;
      const paths = [...state.pending];
      state.pending.clear();
      runBatch(registry, environmentId, pendingSession, paths, context);
    });
  };

  const metadataFamily = Atom.family((key: string) => {
    const [environmentId, normalizedPath] = JSON.parse(key) as [EnvironmentId, string];
    const slotAtom = slotFamily(key);
    const lastSeen = new WeakMap<
      AtomRegistry.AtomRegistry,
      { readonly slot: SlotState; readonly session: RpcSession | null }
    >();

    return Atom.make((get): FileMetadataResult<E> => {
      const registry = get.registry;
      const rt = get(runtime);
      const connectionResult = get(environmentConnectionAtom(runtime, environmentId));
      const slot = get(slotAtom);
      const state = batchStateFor(registry, environmentId);

      get.addFinalizer(() => {
        if (state.mountedNullExpires.delete(normalizedPath)) {
          rescheduleNullExpiryTimer(
            registry,
            environmentId,
            state,
            readCurrentTimeMillis(state.lastContext),
          );
        }
      });

      if (rt._tag === "Failure") {
        return AsyncResult.failure<FilesystemEntryMetadata | null, FileMetadataError<E>>(
          rt.cause as Cause.Cause<FileMetadataError<E>>,
        );
      }
      if (rt._tag === "Initial") return AsyncResult.initial(true);
      state.lastContext = rt.value;

      const connection = AsyncResult.getOrElse(connectionResult, () => null);
      if (connection === null) return AsyncResult.initial(true);

      const [connectionState, sessionOption] = connection;
      const previousResult = get.self<FileMetadataResult<E>>();
      const previousValue = Option.flatMap(previousResult, AsyncResult.value);

      switch (connectionState.phase) {
        case "connected": {
          if (Option.isNone(sessionOption)) return AsyncResult.initial(true);
          const session = sessionOption.value;
          const isFreshMount = Option.isNone(previousResult);
          const prev = lastSeen.get(registry);
          const isManualRefresh =
            !isFreshMount && prev !== undefined && prev.slot === slot && prev.session === session;
          lastSeen.set(registry, { slot, session });

          if (isFreshMount) {
            failures.get(registry)?.delete(key);
          }

          if (isManualRefresh) {
            cache.get(session)?.delete(normalizedPath);
            failures.get(registry)?.delete(key);
            state.mountedNullExpires.delete(normalizedPath);
            enqueuePath(registry, environmentId, session, normalizedPath, rt.value, true);
            return Option.isSome(previousValue)
              ? AsyncResult.success(previousValue.value, { waiting: true })
              : AsyncResult.initial(true);
          }

          const now = readCurrentTimeMillis(rt.value);
          const cached = knownEntry(session, normalizedPath, now);
          if (cached !== undefined) {
            if (cached.value === null) {
              state.mountedNullExpires.set(normalizedPath, cached.expires);
              rescheduleNullExpiryTimer(registry, environmentId, state, now);
            } else if (state.mountedNullExpires.delete(normalizedPath)) {
              rescheduleNullExpiryTimer(registry, environmentId, state, now);
            }
            return AsyncResult.success(cached.value);
          }

          const failure = failures.get(registry)?.get(key);
          if (
            failure !== undefined &&
            failure.session === session &&
            failure.token === slot.token
          ) {
            return failure.result;
          }

          enqueuePath(registry, environmentId, session, normalizedPath, rt.value);
          return Option.isSome(previousValue)
            ? AsyncResult.success(previousValue.value, { waiting: true })
            : AsyncResult.initial(true);
        }
        case "connecting":
        case "backoff":
          return connectionState.lastFailure !== null && Option.isNone(previousValue)
            ? AsyncResult.fail(connectionState.lastFailure)
            : AsyncResult.initial(true);
        case "available":
        case "offline":
        case "blocked":
          return AsyncResult.fail(
            connectionState.lastFailure ?? unavailableError(environmentId, connectionState.phase),
          );
      }
    }).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-data:filesystem:metadata:${environmentId}:${normalizedPath}`),
    );
  });

  const metadata = (target: { environmentId: EnvironmentId; input: FileMetadataInput }) =>
    metadataFamily(slotKey(target.environmentId, normalizeFileMetadataPath(target.input.path)));

  const rememberEntries = Effect.fnUntraced(function* (
    cwd: string,
    entries: ReadonlyArray<ProjectEntry>,
    isCurrent?: (session: RpcSession) => boolean,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const session = yield* SubscriptionRef.get(supervisor.session);
    if (session._tag === "None") return;
    const now = yield* Clock.currentTimeMillis;
    if (isCurrent && !isCurrent(session.value)) return;
    for (const entry of entries) {
      const path = resolveWorkspaceFilePath(entry.path, cwd);
      if (entry.kind === "directory") {
        if (knownEntry(session.value, path, now)?.value?.kind !== "directory")
          remember(session.value, path, { kind: "directory" }, now);
        continue;
      }

      // A file listing can invalidate the cached kind but only a stat supplies full metadata.
      const key = normalizeFileMetadataPath(path);
      const cached = cache.get(session.value);
      if (cached?.get(key)?.value?.kind === "file") continue;
      cached?.delete(key);
    }
  });

  const invalidate = Effect.fnUntraced(function* (path: string) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const session = yield* SubscriptionRef.get(supervisor.session);
    if (session._tag === "Some") {
      invalidationVersions.set(session.value, (invalidationVersions.get(session.value) ?? 0) + 1);
      const key = normalizeFileMetadataPath(path);
      for (const token of inFlight.get(session.value)?.get(key) ?? []) token.valid = false;
      cache.get(session.value)?.delete(key);
    }
  });

  const rememberFile = Effect.fnUntraced(function* (
    cwd: string,
    file: { relativePath: string; byteLength: number },
    isCurrent?: (session: RpcSession) => boolean,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const session = yield* SubscriptionRef.get(supervisor.session);
    if (session._tag === "None") return;
    const path = resolveWorkspaceFilePath(file.relativePath, cwd);
    const now = yield* Clock.currentTimeMillis;
    if (isCurrent && !isCurrent(session.value)) return;
    const previous = knownEntry(session.value, path, now)?.value;
    remember(
      session.value,
      path,
      {
        ...previous,
        kind: "file",
        byteLength: file.byteLength,
      },
      now,
    );
  });

  const seedAfterRead =
    /* Metadata seeding runs on every file read and is covered by the read operation. */
    Effect.fnUntraced(function* <A, ReadError, ReadServices>(
      read: Effect.Effect<A, ReadError, ReadServices>,
      seed: (
        result: A,
        isCurrent: (session: RpcSession) => boolean,
      ) => Effect.Effect<void, never, EnvironmentSupervisor.EnvironmentSupervisor>,
    ) {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const session = yield* SubscriptionRef.get(supervisor.session);
      const version = session._tag === "Some" ? (invalidationVersions.get(session.value) ?? 0) : 0;
      const result = yield* read;
      // Seeding is optional. Any intervening invalidation or reconnect makes
      // the old response unsuitable for the current metadata cache.
      yield* seed(
        result,
        (current) =>
          session._tag === "Some" &&
          current === session.value &&
          (invalidationVersions.get(current) ?? 0) === version,
      );
      return result;
    });

  return {
    metadata,
    rememberEntries,
    rememberFile,
    seedAfterRead,
    invalidate,
    refreshPath,
  };
}
