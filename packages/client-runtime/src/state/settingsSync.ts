import { type EnvironmentId, type SettingsSyncEntries, WS_METHODS } from "@t3tools/contracts";
import { mergeSettingsSyncEntries, sameSettingsSyncEntries } from "@t3tools/shared/settingsSync";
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

/**
 * Reconciles `settings.syncedSettings` across connected, writable environments in 1 RTT without a leader.
 * Merges live maps already carried on `ServerConfig` and pushes `mergeSyncedSettings` to stale peers.
 */
const make = Effect.fn("SettingsSync.make")(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const servers = yield* EnvironmentServers.EnvironmentServers;
  const sessions = yield* EnvironmentSessions.EnvironmentSessions;

  const reconcile = Effect.fn("SettingsSync.reconcile")(function* (
    liveMaps: ReadonlyMap<EnvironmentId, SettingsSyncEntries>,
  ) {
    if (liveMaps.size < 2) return;
    const candidates = [...liveMaps.entries()].map(([environmentId, entries]) => ({
      environmentId,
      entries,
    }));
    const authorized = yield* Effect.forEach(
      candidates,
      (candidate) =>
        sessions.authorize(candidate.environmentId, WS_METHODS.serverUpdateSettings).pipe(
          Effect.timeoutOption(SYNC_RPC_TIMEOUT),
          Effect.map((ok) => (Option.isSome(ok) ? Option.some(candidate) : Option.none())),
          Effect.orElseSucceed(() => Option.none<typeof candidate>()),
        ),
      { concurrency: "unbounded" },
    );
    const writable = authorized.flatMap((entry) => (Option.isSome(entry) ? [entry.value] : []));
    if (writable.length < 2) return;

    let merged: SettingsSyncEntries = {};
    for (const { entries } of writable) merged = mergeSettingsSyncEntries(merged, entries);
    const stale = writable.filter((entry) => !sameSettingsSyncEntries(entry.entries, merged));
    if (stale.length === 0) return;

    yield* Effect.forEach(
      stale,
      ({ environmentId }) =>
        runEnvironmentRpcCommand(environmentId, WS_METHODS.serverUpdateSettings, {
          patch: { mergeSyncedSettings: merged },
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
