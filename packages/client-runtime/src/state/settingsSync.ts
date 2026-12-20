import {
  type EnvironmentId,
  type SettingsSyncEntries,
  syncedItemCollectionForEntryKey,
  WS_METHODS,
} from "@t3tools/contracts";
import {
  mergeSettingsSyncEntries,
  portableSyncedItemEntry,
  sameSettingsSyncEntries,
} from "@t3tools/shared/settingsSync";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import { runEnvironmentRpcCommand } from "./runtime.ts";

const SYNC_RPC_TIMEOUT = Duration.seconds(15);
const PUSH_RETRY = { schedule: Schedule.spaced(Duration.seconds(2)), times: 1 } as const;

function filterEntriesForScopes(
  entries: SettingsSyncEntries,
  canManageProviders: boolean,
  canOperateScripts: boolean,
): SettingsSyncEntries {
  const filtered: Record<string, SettingsSyncEntries[string]> = {};
  for (const [key, entry] of Object.entries(entries)) {
    const collection = syncedItemCollectionForEntryKey(key);
    if (
      !canManageProviders &&
      (collection === "mcpServers" ||
        collection === "providerInstances" ||
        collection === "usageLimitSources")
    ) {
      continue;
    }
    if (!canOperateScripts && collection === "defaultProjectScripts") continue;
    const portable = collection === null ? entry : portableSyncedItemEntry(key, entry);
    if (portable !== undefined) filtered[key] = portable;
  }
  return filtered;
}

/**
 * Reconciles `settings.syncedSettings` across connected, writable environments in 1 RTT without a leader.
 * Merges live maps already carried on `ServerConfig` and pushes `mergeSyncedSettings` to stale peers.
 */
const make = Effect.fn("SettingsSync.make")(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const servers = yield* EnvironmentServers.EnvironmentServers;
  const sessions = yield* EnvironmentSessions.EnvironmentSessions;

  const canAuthorize = (environmentId: EnvironmentId, input?: unknown) =>
    sessions.authorize(environmentId, WS_METHODS.serverUpdateSettings, input).pipe(
      Effect.timeoutOption(SYNC_RPC_TIMEOUT),
      Effect.map(Option.isSome),
      Effect.orElseSucceed(() => false),
    );

  const reconcile = Effect.fn("SettingsSync.reconcile")(function* (
    liveMaps: ReadonlyMap<EnvironmentId, SettingsSyncEntries>,
  ) {
    if (liveMaps.size < 2) return;
    const candidates = [...liveMaps.entries()].map(([environmentId, entries]) => ({
      environmentId,
      entries,
    }));
    const checked = yield* Effect.forEach(
      candidates,
      (candidate) =>
        Effect.gen(function* () {
          if (!(yield* canAuthorize(candidate.environmentId))) return Option.none();
          const [canManageProviders, canOperateScripts] = yield* Effect.all(
            [
              canAuthorize(candidate.environmentId, { patch: { mcpServers: {} } }),
              canAuthorize(candidate.environmentId, { patch: { defaultProjectScripts: [] } }),
            ],
            { concurrency: "unbounded" },
          );
          return Option.some({ ...candidate, canManageProviders, canOperateScripts });
        }),
      { concurrency: "unbounded" },
    );
    const writable = checked.flatMap((entry) => (Option.isSome(entry) ? [entry.value] : []));
    if (writable.length < 2) return;

    let merged: SettingsSyncEntries = {};
    for (const entry of writable) {
      merged = mergeSettingsSyncEntries(
        merged,
        filterEntriesForScopes(entry.entries, entry.canManageProviders, entry.canOperateScripts),
      );
    }

    const pushes = writable.flatMap((entry) => {
      const targetEntries = filterEntriesForScopes(
        merged,
        entry.canManageProviders,
        entry.canOperateScripts,
      );
      const currentEntries = filterEntriesForScopes(
        entry.entries,
        entry.canManageProviders,
        entry.canOperateScripts,
      );
      return sameSettingsSyncEntries(currentEntries, targetEntries)
        ? []
        : [{ environmentId: entry.environmentId, entries: targetEntries }];
    });
    if (pushes.length === 0) return;

    yield* Effect.forEach(
      pushes,
      ({ environmentId, entries }) =>
        runEnvironmentRpcCommand(environmentId, WS_METHODS.serverUpdateSettings, {
          patch: { mergeSyncedSettings: entries },
        }).pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
          Effect.provideService(EnvironmentSessions.EnvironmentSessions, sessions),
          Effect.timeout(SYNC_RPC_TIMEOUT),
          Effect.retry(PUSH_RETRY),
          Effect.catch((error) =>
            Effect.logWarning("Could not merge synced settings onto environment.").pipe(
              Effect.annotateLogs({ environmentId, ...safeErrorLogAttributes(error) }),
              Effect.asVoid,
            ),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
  });

  yield* SubscriptionRef.changes(servers.liveSyncedSettings).pipe(
    Stream.runForEach((liveMaps) =>
      reconcile(liveMaps).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Settings sync reconciliation iteration failed.").pipe(
            Effect.annotateLogs({ cause: Cause.pretty(cause) }),
          ),
        ),
      ),
    ),
    Effect.forkScoped,
  );
});

export const layer = Layer.effectDiscard(make());
