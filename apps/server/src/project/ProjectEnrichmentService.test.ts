import { assert, it } from "@effect/vitest";
import type { RepositoryIdentity } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ProjectEnrichment from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const identity = (workspaceRoot: string, version = 1): RepositoryIdentity => ({
  canonicalKey: `example.test/v${version}${workspaceRoot}`,
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: `https://example.test/v${version}${workspaceRoot}.git`,
  },
  rootPath: workspaceRoot,
});

const waitForAvailable = Effect.fn("ProjectEnrichmentServiceTest.waitForAvailable")(function* (
  service: ProjectEnrichment.ProjectEnrichmentService["Service"],
  workspaceRoot: string,
  predicate: (value: ProjectEnrichment.ProjectEnrichment) => boolean,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const changes = yield* service.subscribeChanges;
      for (;;) {
        const available = yield* service.peek(workspaceRoot);
        if (predicate(available)) return available;
        yield* PubSub.take(changes);
      }
    }),
  );
});

const layer = (
  metadataLayer: Layer.Layer<
    | ProjectFaviconResolver.ProjectFaviconResolver
    | RepositoryIdentityResolver.RepositoryIdentityResolver
  >,
  options: ProjectEnrichment.ProjectEnrichmentServiceOptions = {},
) =>
  Layer.effect(ProjectEnrichment.ProjectEnrichmentService, ProjectEnrichment.make(options)).pipe(
    Layer.provide(metadataLayer),
  );

it.effect("publishes repository completion while favicon enrichment is still pending", () =>
  Effect.gen(function* () {
    const releaseFavicon = yield* Deferred.make<void>();
    const layerMetadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: (workspaceRoot) => Effect.succeed(identity(workspaceRoot)),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: (workspaceRoot) =>
          Deferred.await(releaseFavicon).pipe(Effect.as(`${workspaceRoot}/favicon.svg`)),
      }),
    );

    yield* Effect.gen(function* () {
      const service = yield* ProjectEnrichment.ProjectEnrichmentService;
      const changes = yield* service.subscribeChanges;
      yield* service.request("/completed");

      const change = yield* PubSub.take(changes);
      assert.equal(change.workspaceRoot, "/completed");
      assert.isTrue(change.repositoryIdentityResolved);
      assert.equal(change.enrichment.repositoryIdentity?.canonicalKey, "example.test/v1/completed");
      assert.isNull(change.enrichment.faviconPath);
    }).pipe(Effect.provide(layer(layerMetadata)));
  }),
);

it.effect("keeps repository workers available when every favicon worker is hung", () =>
  Effect.gen(function* () {
    const faviconWorkersStarted = yield* Deferred.make<void>();
    const faviconStarts = yield* Ref.make(0);
    const layerMetadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: (workspaceRoot) => Effect.succeed(identity(workspaceRoot)),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () =>
          Effect.gen(function* () {
            const started = yield* Ref.updateAndGet(faviconStarts, (count) => count + 1);
            if (started === 2) {
              yield* Deferred.succeed(faviconWorkersStarted, undefined);
            }
            return yield* Effect.never;
          }),
      }),
    );

    yield* Effect.gen(function* () {
      const service = yield* ProjectEnrichment.ProjectEnrichmentService;
      yield* service.request("/favicon-hung-a");
      yield* service.request("/favicon-hung-b");
      yield* Deferred.await(faviconWorkersStarted);

      yield* service.request("/repository-later");
      const available = yield* waitForAvailable(
        service,
        "/repository-later",
        (value) => value.repositoryIdentity !== null,
      );

      assert.equal(available.repositoryIdentity?.canonicalKey, "example.test/v1/repository-later");
      assert.equal(yield* Ref.get(faviconStarts), 2);
    }).pipe(
      Effect.provide(
        layer(layerMetadata, {
          cacheCapacity: 8,
          maxPending: 4,
          concurrency: 2,
        }),
      ),
    );
  }),
);

it.effect(
  "reports successful cached null as resolved while cold and failed lookups stay unresolved",
  () =>
    Effect.gen(function* () {
      const repositoryStarted = yield* Deferred.make<void>();
      const releaseRepository = yield* Deferred.make<void>();
      const layerMetadata = Layer.merge(
        Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
          resolve: (workspaceRoot) => {
            if (workspaceRoot === "/no-remote") {
              return Effect.succeed(null);
            }
            if (workspaceRoot === "/fails") {
              return Effect.die("repository resolver failed");
            }
            return Deferred.succeed(repositoryStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseRepository)),
              Effect.as(identity(workspaceRoot)),
            );
          },
        }),
        Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
          invalidate: () => Effect.void,
          resolvePath: () => Effect.succeed(null),
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* ProjectEnrichment.ProjectEnrichmentService;
        const changes = yield* service.subscribeChanges;

        const cold = yield* service.peek("/never-requested");
        assert.isNull(cold.repositoryIdentity);
        assert.isFalse(cold.repositoryIdentityResolved);

        const inFlight = yield* service.getAvailable("/in-flight");
        assert.isNull(inFlight.repositoryIdentity);
        assert.isFalse(inFlight.repositoryIdentityResolved);
        yield* Deferred.await(repositoryStarted);
        assert.isFalse((yield* service.peek("/in-flight")).repositoryIdentityResolved);

        yield* service.request("/no-remote");
        const nullChange = yield* PubSub.take(changes);
        assert.equal(nullChange.workspaceRoot, "/no-remote");
        assert.isTrue(nullChange.repositoryIdentityResolved);
        assert.isNull(nullChange.enrichment.repositoryIdentity);
        assert.isTrue(nullChange.enrichment.repositoryIdentityResolved);

        const warmNull = yield* service.getAvailable("/no-remote");
        assert.isNull(warmNull.repositoryIdentity);
        assert.isTrue(warmNull.repositoryIdentityResolved);

        yield* service.request("/fails");
        const failChange = yield* PubSub.take(changes);
        assert.equal(failChange.workspaceRoot, "/fails");
        assert.isFalse(failChange.repositoryIdentityResolved);
        const failed = yield* service.peek("/fails");
        assert.isNull(failed.repositoryIdentity);
        assert.isFalse(failed.repositoryIdentityResolved);
      }).pipe(Effect.provide(layer(layerMetadata)));
    }),
);

it.effect("keeps the last identity on inspection failure but publishes a confirmed removal", () =>
  Effect.gen(function* () {
    const root = "/fork";
    let state: "ready" | "offline" | "moved" | "removed" = "ready";
    const metadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: (cwd, options) =>
          Effect.suspend(() =>
            state === "offline" || state === "moved"
              ? (options?.onUnavailable?.(
                  state === "moved" ? identity(cwd, 2) : cwd === "/cold" ? identity(cwd) : null,
                ) ?? Effect.succeed(null))
              : Effect.succeed(state === "ready" ? identity(cwd) : null),
          ),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ProjectEnrichment.ProjectEnrichmentService;
      assert.deepEqual(yield* service.readRepositoryIdentity(root), identity(root));
      const changes = yield* service.subscribeChanges;
      state = "offline";
      yield* service.request("/cold");
      const cold = yield* PubSub.take(changes);
      assert.isTrue(cold.repositoryIdentityResolved);
      assert.deepEqual(cold.enrichment.repositoryIdentity, identity("/cold"));
      assert.deepEqual((yield* service.peek("/cold")).repositoryIdentity, identity("/cold"));
      assert.equal(
        (yield* service.readRepositoryIdentity("/cold").pipe(Effect.result))._tag,
        "Failure",
      );
      const refresh = yield* service.refreshRepositoryIdentity(root).pipe(Effect.result);
      assert.equal(refresh._tag, "Failure");
      assert.deepEqual((yield* service.peek(root)).repositoryIdentity, identity(root));
      yield* TestClock.adjust(Duration.seconds(61));
      yield* service.request(root);
      const offline = yield* PubSub.take(changes);
      assert.isFalse(offline.repositoryIdentityResolved);
      assert.deepEqual(offline.enrichment.repositoryIdentity, identity(root));
      state = "moved";
      assert.equal(
        (yield* service.refreshRepositoryIdentity(root).pipe(Effect.result))._tag,
        "Failure",
      );
      assert.deepEqual((yield* service.peek(root)).repositoryIdentity, identity(root, 2));
      const moved = yield* PubSub.take(changes);
      assert.deepEqual(moved.enrichment.repositoryIdentity, identity(root, 2));
      assert.equal(
        (yield* service.readRepositoryIdentity(root).pipe(Effect.result))._tag,
        "Failure",
      );
      state = "removed";
      yield* service.refreshRepositoryIdentity(root);
      const removed = yield* PubSub.take(changes);
      assert.isTrue(removed.repositoryIdentityResolved);
      assert.isNull(removed.enrichment.repositoryIdentity);
    }).pipe(Effect.provide(layer(metadata)));
  }),
);

it.effect(
  "silences warnings and caches missing-directory lookups for 1 minute while preserving failure semantics",
  () =>
    Effect.gen(function* () {
      const root = "/missing-workspace";
      let mode: "ready" | "missing" | "unavailable" = "ready";
      const resolveCalls = yield* Ref.make(0);
      const warnings: Array<string> = [];
      const loggerLayer = Logger.layer(
        [
          Logger.make(({ logLevel, message }) => {
            if (logLevel === "Warn") warnings.push(String(message));
          }),
        ],
        { mergeWithExisting: false },
      );
      const metadata = Layer.merge(
        Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
          resolve: (cwd, options) =>
            Effect.gen(function* () {
              yield* Ref.update(resolveCalls, (count) => count + 1);
              if (mode === "ready") return identity(cwd);
              return yield* (
                options?.onUnavailable?.(
                  null,
                  mode === "missing" ? "missing-directory" : "unavailable",
                ) ?? Effect.succeed(null)
              );
            }),
        }),
        Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
          invalidate: () => Effect.void,
          resolvePath: () => Effect.succeed(null),
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* ProjectEnrichment.ProjectEnrichmentService;
        const changes = yield* service.subscribeChanges;

        assert.deepEqual(yield* service.readRepositoryIdentity(root), identity(root));
        assert.equal(yield* Ref.get(resolveCalls), 1);

        mode = "missing";
        yield* TestClock.adjust(Duration.seconds(61));

        yield* service.request(root, { includeFavicon: false });
        const missingChange = yield* PubSub.take(changes);
        assert.isFalse(missingChange.repositoryIdentityResolved);
        assert.deepEqual(missingChange.enrichment.repositoryIdentity, identity(root));
        assert.deepEqual((yield* service.peek(root)).repositoryIdentity, identity(root));
        assert.isFalse((yield* service.peek(root)).repositoryIdentityResolved);
        assert.equal(
          (yield* service.readRepositoryIdentity(root).pipe(Effect.result))._tag,
          "Failure",
        );
        assert.equal(yield* Ref.get(resolveCalls), 2);
        assert.deepEqual(warnings, []);

        yield* TestClock.adjust(Duration.seconds(10));
        assert.equal(
          (yield* service.readRepositoryIdentity(root).pipe(Effect.result))._tag,
          "Failure",
        );
        yield* service.request(root, { includeFavicon: false });
        assert.equal(yield* Ref.get(resolveCalls), 2);

        yield* service.invalidate([root]);
        assert.isNull((yield* service.peek(root)).repositoryIdentity);
        yield* service.request(root, { includeFavicon: false });
        yield* PubSub.take(changes);
        assert.equal(yield* Ref.get(resolveCalls), 3);
        assert.deepEqual(warnings, []);

        yield* TestClock.adjust(Duration.seconds(61));
        yield* service.request(root, { includeFavicon: false });
        yield* PubSub.take(changes);
        assert.equal(yield* Ref.get(resolveCalls), 4);
        assert.deepEqual(warnings, []);

        mode = "unavailable";
        yield* service.request("/unavailable-workspace", { includeFavicon: false });
        yield* PubSub.take(changes);
        assert.equal(warnings.length, 1);
      }).pipe(Effect.provide(layer(metadata).pipe(Layer.provide(loggerLayer))));
    }),
);

it.effect("deduplicates requests, bounds pending work, and reloads invalidated roots", () =>
  Effect.gen(function* () {
    const firstStarted = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const repositoryCalls = yield* Ref.make<ReadonlyArray<string>>([]);
    const version = yield* Ref.make(1);
    const layerMetadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: (workspaceRoot) =>
          Effect.gen(function* () {
            yield* Ref.update(repositoryCalls, (calls) => [...calls, workspaceRoot]);
            if (workspaceRoot === "/first" && (yield* Ref.get(version)) === 1) {
              yield* Deferred.succeed(firstStarted, undefined);
              yield* Deferred.await(releaseFirst);
            }
            return identity(workspaceRoot, yield* Ref.get(version));
          }),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: (workspaceRoot) => Effect.succeed(`${workspaceRoot}/favicon.svg`),
      }),
    );

    yield* Effect.gen(function* () {
      const service = yield* ProjectEnrichment.ProjectEnrichmentService;
      yield* Effect.forEach(Array.from({ length: 20 }), () => service.request("/first"), {
        concurrency: "unbounded",
        discard: true,
      });
      yield* Deferred.await(firstStarted);
      yield* service.request("/second");
      yield* service.request("/dropped");
      assert.deepEqual(yield* Ref.get(repositoryCalls), ["/first"]);

      yield* Deferred.succeed(releaseFirst, undefined);
      yield* waitForAvailable(service, "/second", (value) => value.repositoryIdentity !== null);
      assert.deepEqual(yield* Ref.get(repositoryCalls), ["/first", "/second"]);

      yield* service.request("/dropped");
      yield* waitForAvailable(service, "/dropped", (value) => value.repositoryIdentity !== null);
      assert.deepEqual(yield* Ref.get(repositoryCalls), ["/first", "/second", "/dropped"]);

      yield* Ref.set(version, 2);
      yield* service.invalidate(["/first"]);
      const invalidated = yield* service.getAvailable("/first");
      assert.isNull(invalidated.repositoryIdentity);
      const refreshed = yield* waitForAvailable(
        service,
        "/first",
        (value) => value.repositoryIdentity?.canonicalKey === "example.test/v2/first",
      );
      assert.equal(refreshed.repositoryIdentity?.canonicalKey, "example.test/v2/first");
      assert.deepEqual(yield* Ref.get(repositoryCalls), [
        "/first",
        "/second",
        "/dropped",
        "/first",
      ]);
    }).pipe(
      Effect.provide(
        layer(layerMetadata, {
          cacheCapacity: 8,
          maxPending: 2,
          concurrency: 1,
        }),
      ),
    );
  }),
);

it.effect(
  "keeps the last resolved repository identity after it expires and while it refreshes",
  () =>
    Effect.gen(function* () {
      const refreshStarted = yield* Deferred.make<void>();
      const releaseRefresh = yield* Deferred.make<void>();
      const resolveCalls = yield* Ref.make(0);
      const layerMetadata = Layer.merge(
        Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
          resolve: (workspaceRoot) =>
            Effect.gen(function* () {
              if ((yield* Ref.updateAndGet(resolveCalls, (count) => count + 1)) > 1) {
                yield* Deferred.succeed(refreshStarted, undefined);
                yield* Deferred.await(releaseRefresh);
              }
              return identity(workspaceRoot);
            }),
        }),
        Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
          invalidate: () => Effect.void,
          resolvePath: () => Effect.succeed(null),
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* ProjectEnrichment.ProjectEnrichmentService;
        const changes = yield* service.subscribeChanges;
        yield* service.request("/widgets");
        const resolved = yield* PubSub.take(changes);
        assert.equal(
          resolved.enrichment.repositoryIdentity?.canonicalKey,
          "example.test/v1/widgets",
        );

        yield* TestClock.adjust(Duration.seconds(61));

        const expired = yield* service.getAvailable("/widgets");
        assert.equal(
          expired.repositoryIdentity?.canonicalKey,
          "example.test/v1/widgets",
          "an expired repository identity should still be returned until a refresh replaces it",
        );

        yield* Deferred.await(refreshStarted);
        const refreshing = yield* service.peek("/widgets");
        assert.equal(
          refreshing.repositoryIdentity?.canonicalKey,
          "example.test/v1/widgets",
          "a repository identity should still be returned while its refresh is pending",
        );
      }).pipe(Effect.provide(layer(layerMetadata)));
    }),
);

it.effect(
  "skips favicon resolution when includeFavicon is false and resolves it on default request",
  () =>
    Effect.gen(function* () {
      const faviconCalls = yield* Ref.make<ReadonlyArray<string>>([]);
      const faviconCompletions = yield* Queue.unbounded<void>();
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "ProjectEnrichmentService.resolveFavicon") {
              Queue.offerUnsafe(faviconCompletions, undefined);
            }
          };
          return span;
        },
      });
      const layerMetadata = Layer.merge(
        Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
          resolve: (workspaceRoot) => Effect.succeed(identity(workspaceRoot)),
        }),
        Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
          invalidate: () => Effect.void,
          resolvePath: (workspaceRoot) =>
            Ref.update(faviconCalls, (calls) => [...calls, workspaceRoot]).pipe(
              Effect.as(`${workspaceRoot}/favicon.svg`),
            ),
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* ProjectEnrichment.ProjectEnrichmentService;
        const changes = yield* service.subscribeChanges;
        const awaitFavicon = (workspaceRoot: string) =>
          Effect.gen(function* () {
            for (;;) {
              const peeked = yield* service.peek(workspaceRoot);
              if (peeked.faviconPath !== null) return peeked.faviconPath;
              yield* Queue.take(faviconCompletions);
            }
          });

        const cold = yield* service.getAvailable("/shell-only-a", { includeFavicon: false });
        assert.isNull(cold.repositoryIdentity);
        assert.isNull(cold.faviconPath);
        const changeA = yield* PubSub.take(changes);
        assert.equal(changeA.workspaceRoot, "/shell-only-a");
        assert.isTrue(changeA.repositoryIdentityResolved);
        assert.equal(
          changeA.enrichment.repositoryIdentity?.canonicalKey,
          "example.test/v1/shell-only-a",
        );
        assert.isNull(changeA.enrichment.faviconPath);

        yield* service.request("/shell-only-b", { includeFavicon: false });
        const changeB = yield* PubSub.take(changes);
        assert.equal(changeB.workspaceRoot, "/shell-only-b");
        assert.isTrue(changeB.repositoryIdentityResolved);
        assert.equal(
          changeB.enrichment.repositoryIdentity?.canonicalKey,
          "example.test/v1/shell-only-b",
        );
        assert.isNull(changeB.enrichment.faviconPath);

        yield* service.request("/shell-sentinel");
        assert.equal(yield* awaitFavicon("/shell-sentinel"), "/shell-sentinel/favicon.svg");
        assert.deepEqual(yield* Ref.get(faviconCalls), ["/shell-sentinel"]);

        yield* service.request("/shell-only-a");
        assert.equal(yield* awaitFavicon("/shell-only-a"), "/shell-only-a/favicon.svg");
        assert.deepEqual(yield* Ref.get(faviconCalls), ["/shell-sentinel", "/shell-only-a"]);
      }).pipe(
        Effect.provide(
          layer(layerMetadata, { concurrency: 1 }).pipe(
            Layer.provide(Layer.succeed(Tracer.Tracer, tracer)),
          ),
        ),
      );
    }),
);
