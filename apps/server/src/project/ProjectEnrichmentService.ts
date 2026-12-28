import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

import { withoutParentSpan } from "../serverActivation.ts";
import { isOnFuseMount } from "../workspace/WorkspacePaths.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const DEFAULT_CACHE_CAPACITY = 512;
const DEFAULT_MAX_PENDING = 512;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_SUCCESS_TTL = Duration.minutes(1);
// Frequent shell reads scan ~20 files per project; icons change rarely, so cache longer than identities.
const DEFAULT_FAVICON_TTL = Duration.minutes(15);
const FAILURE_BASE_TTL = Duration.seconds(5);
const FAILURE_MAX_TTL = Duration.minutes(15);

export interface ProjectEnrichment {
  readonly repositoryIdentity: RepositoryIdentity | null;
  readonly faviconPath: string | null;
  readonly repositoryIdentityResolved: boolean;
}

export interface ProjectEnrichmentChange {
  readonly workspaceRoot: string;
  readonly enrichment: ProjectEnrichment;
  readonly repositoryIdentityResolved: boolean;
}

export interface ProjectEnrichmentServiceOptions {
  readonly cacheCapacity?: number;
  readonly maxPending?: number;
  readonly concurrency?: number;
}

export class ProjectEnrichmentService extends Context.Service<
  ProjectEnrichmentService,
  {
    readonly peek: (workspaceRoot: string) => Effect.Effect<ProjectEnrichment>;
    readonly request: (workspaceRoot: string) => Effect.Effect<void>;
    readonly getAvailable: (workspaceRoot: string) => Effect.Effect<ProjectEnrichment>;
    readonly readRepositoryIdentity: (
      workspaceRoot: string,
    ) => Effect.Effect<RepositoryIdentity | null>;
    readonly invalidate: (workspaceRoots: Iterable<string>) => Effect.Effect<void>;
    /** Re-resolves past both identity caches and publishes a found identity, leaving the favicon alone. */
    readonly refreshRepositoryIdentity: (workspaceRoot: string) => Effect.Effect<void>;
    readonly subscribeChanges: Effect.Effect<
      PubSub.Subscription<ProjectEnrichmentChange>,
      never,
      Scope.Scope
    >;
  }
>()("t3/project/ProjectEnrichmentService") {}

function availableValue<A, E>(cached: Option.Option<Exit.Exit<A, E>>): A | null {
  return Option.match(cached, {
    onNone: () => null,
    onSome: (exit) =>
      Exit.match(exit, {
        onFailure: () => null,
        onSuccess: (value) => value,
      }),
  });
}

function isSuccessfullyResolved<A, E>(cached: Option.Option<Exit.Exit<A, E>>): boolean {
  return Option.match(cached, {
    onNone: () => false,
    onSome: (exit) => Exit.isSuccess(exit),
  });
}

// A folder on a dead or disconnected drive fails every lookup, so each failure in a row doubles
// the wait before the next one.
const makeLookupTtl = (successTtl: Duration.Duration) => {
  const failureStreaks = new Map<string, number>();
  return {
    timeToLive: <A, E>(exit: Exit.Exit<Exit.Exit<A, E>>, workspaceRoot: string) => {
      if (Exit.isSuccess(exit) && Exit.isSuccess(exit.value)) {
        failureStreaks.delete(workspaceRoot);
        return successTtl;
      }
      const streak = failureStreaks.get(workspaceRoot) ?? 0;
      failureStreaks.set(workspaceRoot, streak + 1);
      return Duration.min(Duration.times(FAILURE_BASE_TTL, 2 ** streak), FAILURE_MAX_TTL);
    },
    reset: (workspaceRoot: string) => failureStreaks.delete(workspaceRoot),
  };
};

interface EnrichmentWorkLane {
  readonly pendingRoots: Ref.Ref<ReadonlySet<string>>;
  readonly queue: Queue.Queue<string>;
}

export const make = Effect.fn("ProjectEnrichmentService.make")(function* (
  options: ProjectEnrichmentServiceOptions = {},
) {
  const repositoryIdentityResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const faviconResolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cacheCapacity = Math.max(1, options.cacheCapacity ?? DEFAULT_CACHE_CAPACITY);
  const maxPending = Math.max(1, options.maxPending ?? DEFAULT_MAX_PENDING);
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);

  // Outlives the cache entry so an expired or refreshing identity still reads as its last value.
  const lastRepositoryIdentities = new Map<string, RepositoryIdentity>();
  // `invalidate` drops a root's in-flight lookup so its late result cannot overwrite a newer one.
  const lookupsInFlight = new Map<string, object>();
  const rememberRepositoryIdentity = (
    workspaceRoot: string,
    repositoryIdentity: RepositoryIdentity | null,
  ) => {
    lastRepositoryIdentities.delete(workspaceRoot);
    if (repositoryIdentity === null) return;
    if (lastRepositoryIdentities.size >= cacheCapacity) {
      const oldestRoot = lastRepositoryIdentities.keys().next().value;
      if (oldestRoot !== undefined) lastRepositoryIdentities.delete(oldestRoot);
    }
    lastRepositoryIdentities.set(workspaceRoot, repositoryIdentity);
  };

  const repositoryIdentityTtl = makeLookupTtl(DEFAULT_SUCCESS_TTL);
  const repositoryIdentityCache = yield* Cache.makeWith(
    (workspaceRoot: string) =>
      Effect.suspend(() => {
        const lookup = {};
        lookupsInFlight.set(workspaceRoot, lookup);
        const isCurrent = () => lookupsInFlight.get(workspaceRoot) === lookup;
        return Effect.exit(repositoryIdentityResolver.resolve(workspaceRoot)).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              if (Exit.isSuccess(result) && isCurrent()) {
                rememberRepositoryIdentity(workspaceRoot, result.value);
              }
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (isCurrent()) lookupsInFlight.delete(workspaceRoot);
            }),
          ),
        );
      }),
    {
      capacity: cacheCapacity,
      timeToLive: repositoryIdentityTtl.timeToLive,
    },
  );
  const faviconTtl = makeLookupTtl(DEFAULT_FAVICON_TTL);
  const faviconCache = yield* Cache.makeWith(
    (workspaceRoot: string) => Effect.exit(faviconResolver.resolvePath(workspaceRoot)),
    {
      capacity: cacheCapacity,
      // A missing folder answers at once, so it needs no backoff and shows its icon soon after
      // its drive is back.
      timeToLive: (exit, workspaceRoot) =>
        Exit.isSuccess(exit) &&
        Option.exists(
          Exit.findErrorOption(exit.value),
          ProjectFaviconResolver.isMissingWorkspaceRoot,
        )
          ? FAILURE_BASE_TTL
          : faviconTtl.timeToLive(exit, workspaceRoot),
    },
  );
  const makeWorkLane = Effect.gen(function* () {
    const pendingRoots = yield* Ref.make<ReadonlySet<string>>(new Set());
    const queue = yield* Effect.acquireRelease(Queue.dropping<string>(maxPending), (queue) =>
      Queue.shutdown(queue),
    );
    return { pendingRoots, queue } satisfies EnrichmentWorkLane;
  });
  const repositoryIdentityLane = yield* makeWorkLane;
  const faviconLane = yield* makeWorkLane;
  const changes = yield* Effect.acquireRelease(
    PubSub.sliding<ProjectEnrichmentChange>(256),
    (pubsub) => PubSub.shutdown(pubsub),
  );

  const removePending = (lane: EnrichmentWorkLane, workspaceRoot: string) =>
    Ref.update(lane.pendingRoots, (current) => {
      if (!current.has(workspaceRoot)) return current;
      const next = new Set(current);
      next.delete(workspaceRoot);
      return next;
    });

  const reservePending = (lane: EnrichmentWorkLane, workspaceRoot: string) =>
    Ref.modify(lane.pendingRoots, (current) => {
      if (current.has(workspaceRoot) || current.size >= maxPending) {
        return [false, current] as const;
      }
      const next = new Set(current);
      next.add(workspaceRoot);
      return [true, next] as const;
    });

  const logFailure = <A, E>(
    workspaceRoot: string,
    field: "repositoryIdentity" | "faviconPath",
    result: Exit.Exit<A, E>,
  ) =>
    Exit.isFailure(result)
      ? Effect.logWarning("Failed to enrich optional project metadata", {
          workspaceRoot,
          field,
          cause: Cause.pretty(result.cause),
        })
      : Effect.void;

  const resolveRepositoryIdentity = Effect.fn("ProjectEnrichmentService.resolveRepositoryIdentity")(
    function* (workspaceRoot: string) {
      const repositoryIdentity = yield* Cache.get(repositoryIdentityCache, workspaceRoot);
      yield* logFailure(workspaceRoot, "repositoryIdentity", repositoryIdentity);
      const faviconPath = yield* Cache.getSuccess(faviconCache, workspaceRoot);
      const repositoryIdentityResolved = Exit.isSuccess(repositoryIdentity);
      yield* PubSub.publish(changes, {
        workspaceRoot,
        repositoryIdentityResolved,
        enrichment: {
          repositoryIdentity: availableValue(Option.some(repositoryIdentity)),
          faviconPath: availableValue(faviconPath),
          repositoryIdentityResolved,
        },
      });
    },
  );

  // Background lookups stay out of FUSE mounts: a file call into a stalled one never returns.
  // Such a project gets its identity when a turn ends or a handoff reads it, and keeps the last one.
  // Untraced: `resolveRepositoryIdentity` spans the work.
  const enrichRepositoryIdentity = Effect.fnUntraced(function* (workspaceRoot: string) {
    const onFuseMount = yield* isOnFuseMount(workspaceRoot).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (!onFuseMount) yield* resolveRepositoryIdentity(workspaceRoot);
  });

  const resolveFavicon = Effect.fn("ProjectEnrichmentService.resolveFavicon")(function* (
    workspaceRoot: string,
  ) {
    const faviconPath = yield* Cache.get(faviconCache, workspaceRoot);
    const isMissingWorkspaceRoot = Option.exists(
      Exit.findErrorOption(faviconPath),
      ProjectFaviconResolver.isMissingWorkspaceRoot,
    );
    if (isMissingWorkspaceRoot) {
      return;
    }
    yield* logFailure(workspaceRoot, "faviconPath", faviconPath);
  });

  const startWorkers = (
    lane: EnrichmentWorkLane,
    resolve: (workspaceRoot: string) => Effect.Effect<void>,
  ) => {
    const worker = Queue.take(lane.queue).pipe(
      Effect.flatMap((workspaceRoot) =>
        resolve(workspaceRoot).pipe(Effect.ensuring(removePending(lane, workspaceRoot))),
      ),
      Effect.forever,
      withoutParentSpan,
    );
    return Effect.forEach(Array.from({ length: concurrency }), () => Effect.forkScoped(worker), {
      discard: true,
    });
  };
  yield* Effect.all(
    [
      startWorkers(repositoryIdentityLane, enrichRepositoryIdentity),
      startWorkers(faviconLane, resolveFavicon),
    ],
    { concurrency: "unbounded", discard: true },
  );

  // Every project read lands here; only an actual enqueue gets a span, the resolve workers trace the work.
  const requestLane = Effect.fnUntraced(function* (
    lane: EnrichmentWorkLane,
    workspaceRoot: string,
    field: "repositoryIdentity" | "faviconPath",
  ) {
    if (!(yield* reservePending(lane, workspaceRoot))) return;
    yield* Effect.gen(function* () {
      if (!(yield* Queue.offer(lane.queue, workspaceRoot))) {
        yield* removePending(lane, workspaceRoot);
        yield* Effect.logWarning("Project metadata enrichment queue is full", {
          workspaceRoot,
          field,
        });
      }
    }).pipe(Effect.withSpan("ProjectEnrichmentService.requestLane"));
  });

  // peek/request/getAvailable run per project on every shell read, inside the caller's span; own spans were ~0ms noise.
  const peek: ProjectEnrichmentService["Service"]["peek"] = Effect.fnUntraced(
    function* (workspaceRoot) {
      const [repositoryIdentity, faviconPath] = yield* Effect.all(
        [
          Cache.getSuccess(repositoryIdentityCache, workspaceRoot),
          Cache.getSuccess(faviconCache, workspaceRoot),
        ] as const,
        { concurrency: "unbounded" },
      );
      const repositoryIdentityResolved = isSuccessfullyResolved(repositoryIdentity);
      return {
        repositoryIdentity: repositoryIdentityResolved
          ? availableValue(repositoryIdentity)
          : (lastRepositoryIdentities.get(workspaceRoot) ?? null),
        faviconPath: availableValue(faviconPath),
        repositoryIdentityResolved,
      };
    },
  );

  const request: ProjectEnrichmentService["Service"]["request"] = Effect.fnUntraced(
    function* (workspaceRoot) {
      const [hasRepositoryIdentity, hasFaviconPath] = yield* Effect.all(
        [Cache.has(repositoryIdentityCache, workspaceRoot), Cache.has(faviconCache, workspaceRoot)],
        { concurrency: "unbounded" },
      );
      yield* Effect.all(
        [
          hasRepositoryIdentity
            ? Effect.void
            : requestLane(repositoryIdentityLane, workspaceRoot, "repositoryIdentity"),
          hasFaviconPath ? Effect.void : requestLane(faviconLane, workspaceRoot, "faviconPath"),
        ],
        { concurrency: "unbounded", discard: true },
      );
    },
  );

  const getAvailable: ProjectEnrichmentService["Service"]["getAvailable"] = Effect.fnUntraced(
    function* (workspaceRoot) {
      const available = yield* peek(workspaceRoot);
      yield* request(workspaceRoot);
      return available;
    },
  );

  const readRepositoryIdentity: ProjectEnrichmentService["Service"]["readRepositoryIdentity"] =
    Effect.fn("ProjectEnrichmentService.readRepositoryIdentity")(function* (workspaceRoot) {
      const resolved = yield* Cache.get(repositoryIdentityCache, workspaceRoot);
      return Exit.isSuccess(resolved) ? resolved.value : null;
    });

  const invalidate: ProjectEnrichmentService["Service"]["invalidate"] = Effect.fn(
    "ProjectEnrichmentService.invalidate",
  )(function* (workspaceRoots) {
    yield* Effect.forEach(
      new Set(workspaceRoots),
      (workspaceRoot) =>
        Effect.all(
          [
            Cache.invalidate(repositoryIdentityCache, workspaceRoot),
            Effect.sync(() => {
              lookupsInFlight.delete(workspaceRoot);
              lastRepositoryIdentities.delete(workspaceRoot);
              repositoryIdentityTtl.reset(workspaceRoot);
              faviconTtl.reset(workspaceRoot);
            }),
            Cache.invalidate(faviconCache, workspaceRoot),
            // The resolver keeps its own misses, which would outlive a clone filling the folder.
            faviconResolver.invalidate(workspaceRoot),
          ],
          { concurrency: "unbounded", discard: true },
        ),
      { discard: true },
    );
  });

  const refreshRepositoryIdentity: ProjectEnrichmentService["Service"]["refreshRepositoryIdentity"] =
    Effect.fn("ProjectEnrichmentService.refreshRepositoryIdentity")(function* (workspaceRoot) {
      // Remote-less folders hit this after every turn; publishing their unchanged null would
      // push a shell frame to every subscriber. A Git timeout keeps the last identity too.
      const identity = yield* repositoryIdentityResolver
        .resolve(workspaceRoot, { refresh: true })
        .pipe(Effect.orElseSucceed(() => null));
      if (identity === null) return;
      yield* Cache.invalidate(repositoryIdentityCache, workspaceRoot);
      yield* resolveRepositoryIdentity(workspaceRoot);
    });

  return ProjectEnrichmentService.of({
    peek,
    request,
    getAvailable,
    readRepositoryIdentity,
    invalidate,
    refreshRepositoryIdentity,
    subscribeChanges: PubSub.subscribe(changes),
  });
});

export const layer = Layer.effect(ProjectEnrichmentService, make());
