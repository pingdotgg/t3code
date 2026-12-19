import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as KeepAwake from "../background/KeepAwake.ts";
import { ServerConfig } from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import { machineHasWork, workLease } from "./providerMaintenanceCommandCoordinator.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const DAY_MS = 86_400_000;

const Release = Schema.Struct({
  version: Schema.String,
  firstSeenAt: Schema.Number,
  attempts: Schema.Number,
  retryAt: Schema.NullOr(Schema.Number),
});
const decodeReleases = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Release]))),
);

export const sweep = Effect.fn("ProviderAutoUpdate.sweep")(function* (
  machineBusy: Effect.Effect<boolean>,
  filePath: string,
) {
  const settings = yield* Settings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const isIdle = Effect.gen(function* () {
    // Other T3 servers on this machine run the same CLIs and publish their work as a lease.
    return !(yield* KeepAwake.hasProviderWork) && !(yield* machineBusy);
  }).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.orElseSucceed(() => false),
  );
  const isEligible = Effect.fn("ProviderAutoUpdate.isEligible")(
    function* (release: typeof Release.Type) {
      const current = yield* settings.getSettings;
      return (
        current.autoUpdateProviders &&
        current.enableProviderUpdateChecks &&
        (release.attempts > 0 ||
          (yield* Clock.currentTimeMillis) >=
            release.firstSeenAt + current.providerUpdateDelayHours * 3_600_000) &&
        (yield* isIdle)
      );
    },
    Effect.orElseSucceed(() => false),
  );
  const current = yield* settings.getSettings;
  if (!current.autoUpdateProviders || !current.enableProviderUpdateChecks) return;
  const idle = yield* isIdle;
  const fs = yield* FileSystem.FileSystem;
  const seen = new Map(
    yield* fs.readFileString(filePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed("[]"),
      ),
      Effect.flatMap(decodeReleases),
      Effect.catchTags({ SchemaError: () => Effect.succeed([] as const) }),
    ),
  );
  const save = () => writeFileStringAtomically({ filePath, contents: JSON.stringify([...seen]) });
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const runner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
  const now = yield* Clock.currentTimeMillis;
  // While busy, remember releases found by regular probes without launching more probes.
  const providers = yield* idle ? registry.refresh() : registry.getProviders;
  for (const { instanceId } of providers) {
    // Re-read: an update's result lands on every instance sharing its installation.
    const next = (yield* registry.getProviders).find((p) => p.instanceId === instanceId);
    const latest = next?.versionAdvisory?.latestVersion;
    const compatibility = next?.compatibilityAdvisory?.latestVersionStatus;
    if (
      !next?.enabled ||
      next.versionAdvisory?.status !== "behind_latest" ||
      !next.versionAdvisory.canUpdate ||
      !latest
    )
      continue;
    // Accounts sharing one CLI share its record; separate CLIs of one provider each have their own.
    const installation =
      ProviderMaintenanceRunner.installationTargetKey(
        next.driver,
        yield* registry.getProviderMaintenanceCapabilitiesForInstance(instanceId, next.driver),
      ) ?? instanceId;
    if (compatibility === "broken" || compatibility === "unsupported") {
      if (seen.delete(installation)) yield* save();
      continue;
    }
    const previous = seen.get(installation);
    const release =
      previous?.version === latest
        ? previous
        : {
            version: latest,
            firstSeenAt: now,
            attempts: 0,
            retryAt: 0,
          };
    if (release !== previous) {
      seen.set(installation, release);
      yield* save();
    }
    if (release.attempts >= 2) continue;
    // A crash or failed completion write leaves no known finish time. Wait a full day from recovery.
    if (release.retryAt === null) {
      seen.set(installation, { ...release, retryAt: now + DAY_MS });
      yield* save();
      continue;
    }
    if (!idle || now < release.retryAt || !(yield* isEligible(release))) continue;
    // Reserve the attempt before running the installer so a failed write cannot grant extra retries.
    const attempt = { ...release, attempts: release.attempts + 1, retryAt: null };
    seen.set(installation, attempt);
    yield* save();
    const finishedAt = next.updateState?.finishedAt;
    yield* runner
      .updateProvider({
        provider: next.driver,
        instanceId,
        // Only the release checked by this sweep. An installer that names no version before
        // installing is trusted with the one checked here.
        canStart: (version) =>
          version === null || version.replace(/^v/, "") === latest.replace(/^v/, "")
            ? isEligible(release)
            : Effect.succeed(false),
      })
      .pipe(Effect.ignore);
    // A dropped update puts back the state it replaced, so only a finished attempt counts.
    const after = (yield* registry.getProviders).find((p) => p.instanceId === instanceId);
    if (after?.updateState?.finishedAt === finishedAt) {
      seen.set(installation, release);
      yield* save();
    } else if (attempt.attempts === 1) {
      seen.set(installation, { ...attempt, retryAt: (yield* Clock.currentTimeMillis) + DAY_MS });
      yield* save();
    }
  }
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    // Every server publishes its work, whether or not its own automatic updates are on.
    yield* KeepAwake.holdWhileWanted(
      yield* KeepAwake.activeWork(KeepAwake.hasProviderWork),
      // A lost lease is taken again at once; a lock directory that cannot be used is retried slowly.
      Effect.scoped(Effect.flatMap(workLease(), ({ lost }) => lost)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not hold provider work lease", { cause }).pipe(
            Effect.andThen(Effect.sleep("1 minute")),
          ),
        ),
        Effect.forever,
      ),
    ).pipe(forkParked);
    const path = yield* Path.Path;
    const filePath = path.join((yield* ServerConfig).stateDir, "provider-auto-updates.json");
    // The first pass waits out startup's provider probes; later ones run every 30 minutes.
    yield* Effect.sleep("5 minutes").pipe(
      Effect.andThen(
        sweep(machineHasWork(), filePath).pipe(
          Effect.catchCause((cause) => Effect.logWarning("Provider auto-update failed", { cause })),
          Effect.andThen(Effect.sleep("30 minutes")),
          Effect.forever,
        ),
      ),
      forkParked,
    );
  }),
);
