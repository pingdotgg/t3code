import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { clearBootSnapshot, clearBootSnapshotEnvironment } from "../persistence/boot-snapshot";
import * as MobileDatabase from "../persistence/mobile-database-service";
import { projectFaviconDatabaseCache } from "../lib/projectFaviconDatabaseCache";
import * as Runtime from "../lib/runtime";

export interface EnvironmentClientCacheSummary {
  readonly environmentId: EnvironmentId;
  readonly recordCount: number;
  readonly payloadBytes: number;
  readonly kinds: Readonly<Partial<Record<MobileDatabase.ClientCacheKind, number>>>;
}

export interface ClientCacheSummary {
  readonly recordCount: number;
  readonly payloadBytes: number;
  readonly environments: ReadonlyArray<EnvironmentClientCacheSummary>;
}

export type ClientCacheClearScope =
  | { readonly type: "all" }
  | { readonly type: "environment"; readonly environmentId: EnvironmentId };

function aggregateCacheSummary(
  rows: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly kind: MobileDatabase.ClientCacheKind;
    readonly recordCount: number;
    readonly payloadBytes: number;
  }>,
): ClientCacheSummary {
  const environments = new Map<EnvironmentId, EnvironmentClientCacheSummary>();
  let recordCount = 0;
  let payloadBytes = 0;

  for (const row of rows) {
    recordCount += row.recordCount;
    payloadBytes += row.payloadBytes;
    const current = environments.get(row.environmentId) ?? {
      environmentId: row.environmentId,
      recordCount: 0,
      payloadBytes: 0,
      kinds: {},
    };
    environments.set(row.environmentId, {
      environmentId: row.environmentId,
      recordCount: current.recordCount + row.recordCount,
      payloadBytes: current.payloadBytes + row.payloadBytes,
      kinds: { ...current.kinds, [row.kind]: row.recordCount },
    });
  }

  return {
    recordCount,
    payloadBytes,
    environments: [...environments.values()],
  };
}

const clientCacheRuntime = Atom.runtime(Runtime.layer);

export const clientCacheSummaryAtom = clientCacheRuntime
  .atom(
    MobileDatabase.MobileDatabase.pipe(
      Effect.flatMap((database) => database.inspectCaches),
      Effect.map(aggregateCacheSummary),
    ),
  )
  .pipe(Atom.withLabel("mobile:client-cache:summary"));

export const clearClientCacheAtom = clientCacheRuntime
  .fn((scope: ClientCacheClearScope, get) =>
    Effect.promise(() =>
      scope.type === "all"
        ? projectFaviconDatabaseCache.clearAll()
        : projectFaviconDatabaseCache.clearEnvironment(scope.environmentId),
    ).pipe(
      Effect.andThen(MobileDatabase.MobileDatabase),
      Effect.flatMap((database) =>
        scope.type === "all"
          ? database.clearAllCaches
          : database.clearEnvironmentCache(scope.environmentId),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          // The boot snapshot holds Home's first rows (thread titles); a cleared cache must not paint them.
          if (scope.type === "all") clearBootSnapshot();
          else clearBootSnapshotEnvironment(scope.environmentId);
          get.refresh(clientCacheSummaryAtom);
        }),
      ),
    ),
  )
  .pipe(Atom.withLabel("mobile:client-cache:clear"));
