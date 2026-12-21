import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AtomRegistry } from "effect/reactivity";

import * as Persistence from "../platform/persistence.ts";
import {
  invalidateCachedVcsRefs,
  invalidateCachedVcsRefsIfChanged,
  invalidateVcsRefs,
  recordVcsCwdRepository,
  vcsRefsCacheStateAtom,
} from "./vcsRefInvalidation.ts";

function makeCacheLayer() {
  const removed: Array<readonly [EnvironmentId, string]> = [];
  const cleared: Array<EnvironmentId> = [];
  const layer = Layer.succeed(Persistence.EnvironmentCacheStore, {
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: (environmentId, cwd) =>
      Effect.sync(() => {
        removed.push([environmentId, cwd]);
      }),
    clearVcsRefs: (environmentId) =>
      Effect.sync(() => {
        cleared.push(environmentId);
      }),
    clear: () => Effect.void,
  });
  return { layer, removed, cleared };
}

describe("vcsRefInvalidation", () => {
  it.effect(
    "invalidates only linked worktrees of the same repository while leaving unrelated repositories intact",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-1");
        const registry = AtomRegistry.make();
        const { layer, removed, cleared } = makeCacheLayer();

        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-a",
          repositoryId: "/repo-a/.git",
        });
        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-a-wt",
          repositoryId: "/repo-a/.git",
        });
        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-b",
          repositoryId: "/repo-b/.git",
        });

        yield* invalidateCachedVcsRefs(registry, {
          environmentId: envId,
          cwd: "/repo-a-wt",
        }).pipe(Effect.provide(layer));

        expect(cleared).toEqual([]);
        expect(removed).toEqual([
          [envId, "/repo-a"],
          [envId, "/repo-a-wt"],
        ]);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" })).revision,
        ).toBe(1);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a-wt" })).revision,
        ).toBe(1);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-b" })).revision,
        ).toBe(0);
        expect(registry.get(vcsRefsCacheStateAtom({ environmentId: envId })).revision).toBe(0);
      }),
  );

  it.effect("falls back to environment-wide clear when a checkout's repositoryId is unknown", () =>
    Effect.gen(function* () {
      const envId = EnvironmentId.make("env-2");
      const registry = AtomRegistry.make();
      const { layer, removed, cleared } = makeCacheLayer();

      recordVcsCwdRepository(registry, {
        environmentId: envId,
        cwd: "/repo-a",
        repositoryId: "/repo-a/.git",
      });

      yield* invalidateCachedVcsRefs(registry, {
        environmentId: envId,
        cwd: "/unknown-wt",
      }).pipe(Effect.provide(layer));

      expect(cleared).toEqual([envId]);
      expect(removed).toEqual([]);
      expect(registry.get(vcsRefsCacheStateAtom({ environmentId: envId })).revision).toBe(1);
      expect(
        registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" })).revision,
      ).toBe(1);
    }),
  );

  it.effect(
    "bumps all checkouts on environment-wide invalidation and preserves unrelated digests on scoped digest updates",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-3");
        const registry = AtomRegistry.make();
        const { layer, removed, cleared } = makeCacheLayer();

        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-a",
          repositoryId: "/repo-a/.git",
        });
        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-b",
          repositoryId: "/repo-b/.git",
        });

        yield* invalidateCachedVcsRefsIfChanged(
          registry,
          { environmentId: envId, cwd: "/repo-a" },
          "digest-a-1",
        ).pipe(Effect.provide(layer));
        yield* invalidateCachedVcsRefsIfChanged(
          registry,
          { environmentId: envId, cwd: "/repo-b" },
          "digest-b-1",
        ).pipe(Effect.provide(layer));
        // Changing repo-a's digest must not clear repo-b's digest or revision.
        yield* invalidateCachedVcsRefsIfChanged(
          registry,
          { environmentId: envId, cwd: "/repo-a" },
          "digest-a-2",
        ).pipe(Effect.provide(layer));
        yield* invalidateCachedVcsRefsIfChanged(
          registry,
          { environmentId: envId, cwd: "/repo-b" },
          "digest-b-1",
        ).pipe(Effect.provide(layer));

        expect(cleared).toEqual([]);
        expect(removed).toEqual([
          [envId, "/repo-a"],
          [envId, "/repo-b"],
          [envId, "/repo-a"],
        ]);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" })).revision,
        ).toBe(2);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-b" })).revision,
        ).toBe(1);

        invalidateVcsRefs(registry, { environmentId: envId });
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" })).revision,
        ).toBe(3);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-b" })).revision,
        ).toBe(2);
      }),
  );
});
