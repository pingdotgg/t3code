import {
  AuthSettingsWriteScope,
  sessionGrantsScope,
  type EnvironmentId,
  type SettingsSyncEntries,
  WS_METHODS,
} from "@t3tools/contracts";
import {
  mergeSettingsSyncEntries,
  preferenceSyncEntries,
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
const retry = Schedule.exponential("2 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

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
    if (liveMaps.size < 2) return false;
    const checked = yield* Effect.forEach(
      liveMaps,
      ([environmentId, entries]) =>
        sessions.grants(environmentId).pipe(
          Effect.map((grants) => ({
            environmentId,
            entries: preferenceSyncEntries(entries),
            grants,
          })),
        ),
      { concurrency: "unbounded" },
    );
    const incomplete = checked.some(({ grants }) => Option.isNone(grants));
    const writable = checked.filter(
      ({ grants }) =>
        Option.isSome(grants) && sessionGrantsScope(grants.value, AuthSettingsWriteScope),
    );
    if (writable.length < 2) return incomplete;

    let merged: SettingsSyncEntries = {};
    for (const { entries } of writable) merged = mergeSettingsSyncEntries(merged, entries);
    const stale = writable.filter((entry) => !sameSettingsSyncEntries(entry.entries, merged));
    const results = yield* Effect.forEach(
      stale,
      ({ environmentId }) =>
        runEnvironmentRpcCommand(environmentId, WS_METHODS.serverUpdateSettings, {
          patch: { mergeSyncedSettings: merged },
        }).pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
          Effect.provideService(EnvironmentSessions.EnvironmentSessions, sessions),
          Effect.timeout(SYNC_RPC_TIMEOUT),
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logWarning("Could not merge synced settings onto environment.").pipe(
              Effect.annotateLogs({ environmentId, ...safeErrorLogAttributes(error) }),
              Effect.as(false),
            ),
          ),
        ),
      { concurrency: "unbounded" },
    );
    return incomplete || results.includes(false);
  });

  yield* SubscriptionRef.changes(servers.liveSyncedSettings).pipe(
    Stream.changesWith((a, b) => a === b),
    Stream.switchMap((liveMaps) =>
      Stream.fromEffect(
        reconcile(liveMaps).pipe(
          Effect.repeat({ schedule: retry, while: (incomplete) => incomplete }),
          Effect.catchCause((cause) =>
            Effect.logWarning("Settings sync reconciliation iteration failed.").pipe(
              Effect.annotateLogs({ ...safeErrorLogAttributes(Cause.squash(cause)) }),
            ),
          ),
        ),
      ),
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );
});

export const layer = Layer.effectDiscard(make());
