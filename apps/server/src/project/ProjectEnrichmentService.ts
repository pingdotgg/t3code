import { RepositoryIdentity } from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { withoutParentSpan } from "../serverActivation.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const DEFAULT_CACHE_CAPACITY = 512;
const DEFAULT_MAX_PENDING = 512;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_SUCCESS_TTL = Duration.minutes(1);
// Favicon probes scan ~20 files per project; icons change rarely, so cache longer than identities.
const DEFAULT_FAVICON_TTL = Duration.minutes(15);
const DEFAULT_FAILURE_TTL = Duration.seconds(5);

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

class RepositoryInspectionError extends Schema.TaggedError<
  RepositoryInspectionError,
  { readonly brand: unique symbol }
>()("RepositoryInspectionError", {
  workspaceRoot: Schema.String,
  remote: Schema.NullOr(RepositoryIdentity),
  missingWorkspaceRoot: Schema.optional(Schema.Boolean),
}) {
  override get message() {
    return "Could not inspect the project repository.";
  }
}

export class ProjectEnrichmentService extends Context.Service<
  ProjectEnrichmentService,
  {
    readonly peek: (workspaceRoot: string) => Effect.Effect<ProjectEnrichment>;
    readonly request: (
      workspaceRoot: string,
      options?: { readonly includeFavicon?: boolean },
    ) => Effect.Effect<void>;
    readonly getAvailable: (
      workspaceRoot: string,
      options?: { readonly includeFavicon?: boolean },
    ) => Effect.Effect<ProjectEnrichment>;
    readonly readRepositoryIdentity: (
      workspaceRoot: string,
      mode?: "remoteOnly",
    ) => Effect.Effect<RepositoryIdentity | null, RepositoryInspectionError>;
    readonly invalidate: (workspaceRoots: Iterable<string>) => Effect.Effect<void>;
    /** Re-resolves past both identity caches and publishes a found identity, leaving the favicon alone. */
    readonly refreshRepositoryIdentity: (
      workspaceRoot: string,
    ) => Effect.Effect<void, RepositoryInspectionError>;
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

function displayIdentity(result: Exit.Exit<RepositoryIdentity | null, RepositoryInspectionError>) {
  if (Exit.isSuccess(result)) return result.value;
  return Option.getOrUndefined(Exit.findErrorOption(result))?.remote ?? undefined;
}

function isMissingWorkspaceRootResult(
  result: Exit.Exit<RepositoryIdentity | null, RepositoryInspectionError>,
) {
  return Option.exists(
    Exit.findErrorOption(result),
    (error) => error.missingWorkspaceRoot === true,
  );
}

interface EnrichmentWorkLane {
  readonly pendingRoots: Ref.Ref<ReadonlySet<string>>;
  readonly queue: Queue.Queue<string>;
}

export const make = Effect.fn("ProjectEnrichmentService.make")(function* (
  options: ProjectEnrichmentServiceOptions = {},
) {
  const repositoryIdentityResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const faviconResolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
  const cacheCapacity = Math.max(1, options.cacheCapacity ?? DEFAULT_CACHE_CAPACITY);
  const maxPending = Math.max(1, options.maxPending ?? DEFAULT_MAX_PENDING);
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);

  // Outlives the cache entry so an expired or refreshing identity still reads as its last value.
  const lastRepositoryIdentities = new Map<string, RepositoryIdentity>();
  // `invalidate` drops a root's in-flight lookup so its late result cannot overwrite a newer one.
  const lookupsInFlight = new Map<string, object>();
  const inspectRepository = (workspaceRoot: string, refresh = false) =>
    repositoryIdentityResolver.resolve(workspaceRoot, {
      refresh,
      onUnavailable: (remote, reason) =>
        Effect.fail(
          new RepositoryInspectionError({
            workspaceRoot,
            remote,
            ...(reason === "missing-directory" ? { missingWorkspaceRoot: true } : {}),
          }),
        ),
    });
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

  const repositoryIdentityCache = yield* Cache.makeWith(
    (workspaceRoot: string) =>
      Effect.suspend(() => {
        const lookup = {};
        lookupsInFlight.set(workspaceRoot, lookup);
        const isCurrent = () => lookupsInFlight.get(workspaceRoot) === lookup;
        return Effect.exit(inspectRepository(workspaceRoot)).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              const identity = displayIdentity(result);
              if (identity !== undefined && isCurrent()) {
                rememberRepositoryIdentity(workspaceRoot, identity);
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
      timeToLive: Exit.match({
        onFailure: () => DEFAULT_FAILURE_TTL,
        onSuccess: (result) =>
          Exit.isSuccess(result) || isMissingWorkspaceRootResult(result)
            ? DEFAULT_SUCCESS_TTL
            : DEFAULT_FAILURE_TTL,
      }),
    },
  );
  const faviconCache = yield* Cache.makeWith(
    (workspaceRoot: string) => Effect.exit(faviconResolver.resolvePath(workspaceRoot)),
    {
      capacity: cacheCapacity,
      timeToLive: Exit.match({
        onFailure: () => DEFAULT_FAILURE_TTL,
        onSuccess: (result) => (Exit.isSuccess(result) ? DEFAULT_FAVICON_TTL : DEFAULT_FAILURE_TTL),
      }),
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

  const resolveRepositoryIdentity = Effect.fn(
    "ProjectEnrichmentService.resolveRepositoryIdentity",
    {
      attributes: routineSpan,
    },
  )(function* (workspaceRoot: string) {
    const repositoryIdentity = yield* Cache.get(repositoryIdentityCache, workspaceRoot);
    if (!isMissingWorkspaceRootResult(repositoryIdentity)) {
      yield* logFailure(workspaceRoot, "repositoryIdentity", repositoryIdentity);
    }
    const faviconPath = yield* Cache.getSuccess(faviconCache, workspaceRoot);
    const identity = displayIdentity(repositoryIdentity);
    const repositoryIdentityResolved = identity !== undefined;
    yield* PubSub.publish(changes, {
      workspaceRoot,
      repositoryIdentityResolved,
      enrichment: {
        repositoryIdentity: repositoryIdentityResolved
          ? identity
          : (lastRepositoryIdentities.get(workspaceRoot) ?? null),
        faviconPath: availableValue(faviconPath),
        repositoryIdentityResolved,
      },
    });
  });

  const resolveFavicon = Effect.fn("ProjectEnrichmentService.resolveFavicon", {
    attributes: routineSpan,
  })(function* (workspaceRoot: string) {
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
      startWorkers(repositoryIdentityLane, resolveRepositoryIdentity),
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
    }).pipe(Effect.withSpan("ProjectEnrichmentService.requestLane", { attributes: routineSpan }));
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
      const identity = Option.isSome(repositoryIdentity)
        ? displayIdentity(repositoryIdentity.value)
        : undefined;
      const repositoryIdentityResolved = identity !== undefined;
      return {
        repositoryIdentity: repositoryIdentityResolved
          ? identity
          : (lastRepositoryIdentities.get(workspaceRoot) ?? null),
        faviconPath: availableValue(faviconPath),
        repositoryIdentityResolved,
      };
    },
  );

  const request: ProjectEnrichmentService["Service"]["request"] = Effect.fnUntraced(
    function* (workspaceRoot, options) {
      if (options?.includeFavicon === false) {
        if (!(yield* Cache.has(repositoryIdentityCache, workspaceRoot))) {
          yield* requestLane(repositoryIdentityLane, workspaceRoot, "repositoryIdentity");
        }
        return;
      }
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
    function* (workspaceRoot, options) {
      const available = yield* peek(workspaceRoot);
      yield* request(workspaceRoot, options);
      return available;
    },
  );

  const readRepositoryIdentity: ProjectEnrichmentService["Service"]["readRepositoryIdentity"] =
    Effect.fn("ProjectEnrichmentService.readRepositoryIdentity", { attributes: routineSpan })(
      function* (workspaceRoot, mode) {
        if (mode === "remoteOnly")
          return yield* repositoryIdentityResolver.resolve(workspaceRoot, { remoteOnly: true });
        const resolved = yield* Cache.get(repositoryIdentityCache, workspaceRoot);
        return yield* resolved;
      },
    );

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
      // push a shell frame to every subscriber.
      const result = yield* inspectRepository(workspaceRoot, true).pipe(
        Effect.match({ onSuccess: Exit.succeed, onFailure: Exit.fail }),
      );
      const identity = displayIdentity(result);
      const publish =
        identity !== undefined &&
        (identity !== null || lastRepositoryIdentities.has(workspaceRoot));
      lookupsInFlight.delete(workspaceRoot);
      if (identity !== undefined) rememberRepositoryIdentity(workspaceRoot, identity);
      yield* Cache.set(repositoryIdentityCache, workspaceRoot, result);
      if (publish) yield* resolveRepositoryIdentity(workspaceRoot);
      if (Exit.isFailure(result)) return yield* result;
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
