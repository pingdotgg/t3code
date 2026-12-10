import {
  isManagedDriverAllowed,
  type ProviderDriverKind,
  type ProviderInstallState,
} from "@t3tools/contracts";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { ManagedHarnessInstaller } from "./ManagedHarnessInstaller.ts";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

const STARTUP_DELAY = Duration.seconds(60);
const CHECK_INTERVAL = Duration.hours(4);

function isInstallRunning(state: ProviderInstallState): boolean {
  return (
    state.phase === "downloading" || state.phase === "extracting" || state.phase === "verifying"
  );
}

function isNewerVersion(candidate: string, current: string): boolean {
  if (parseSemver(candidate) && parseSemver(current)) {
    return compareSemverVersions(candidate, current) > 0;
  }
  return false;
}

export interface HarnessAutoUpdaterOptions {
  readonly startupDelay?: Duration.Input | undefined;
  readonly checkInterval?: Duration.Input | undefined;
}

export class HarnessAutoUpdater extends Context.Service<
  HarnessAutoUpdater,
  {
    readonly start: () => Effect.Effect<void>;
    readonly runOnce: Effect.Effect<void>;
  }
>()("t3/provider/HarnessAutoUpdater") {}

const make = Effect.fn("HarnessAutoUpdater.make")(function* (options?: HarnessAutoUpdaterOptions) {
  const providerInstallation = yield* ProviderInstallation.ProviderInstallation;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const scope = yield* Effect.scope;

  const startupDelay = options?.startupDelay ?? STARTUP_DELAY;
  const checkInterval = options?.checkInterval ?? CHECK_INTERVAL;

  type AutoUpdateDecision =
    | { readonly kind: "skip" }
    | { readonly kind: "pinned"; readonly version: string }
    | { readonly kind: "latest" };

  const readAutoUpdateDecision = Effect.fn("HarnessAutoUpdater.readAutoUpdateDecision")(function* (
    installer: ManagedHarnessInstaller,
  ): Effect.fn.Return<AutoUpdateDecision> {
    const currentSettings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => null),
    );
    if (
      !currentSettings ||
      !currentSettings.enableProviderUpdateChecks ||
      !currentSettings.autoUpdateManagedHarnesses
    ) {
      return { kind: "skip" };
    }
    if (!isManagedDriverAllowed(serverSettings.managedPolicy, installer.driver)) {
      return { kind: "skip" };
    }
    const unreadable = yield* (
      serverSettings.getUnreadableManagedHarnessVersions ??
      Effect.succeed({ all: false, drivers: new Set<ProviderDriverKind>() })
    );
    if (unreadable.all || unreadable.drivers.has(installer.driver)) {
      return { kind: "skip" };
    }
    const allInstances = yield* instances.listInstances;
    if (
      !allInstances.some((instance) => instance.driverKind === installer.driver && instance.enabled)
    ) {
      return { kind: "skip" };
    }
    const pinnedVersion =
      installer.supportsVersionPinning === false
        ? null
        : (currentSettings.managedHarnessVersions[installer.driver] ?? null);
    return pinnedVersion !== null ? { kind: "pinned", version: pinnedVersion } : { kind: "latest" };
  });

  const hasActiveRunsForDriver = Effect.fn("HarnessAutoUpdater.hasActiveRunsForDriver")(function* (
    driver: ProviderDriverKind,
  ) {
    const driverInstances = (yield* instances.listInstances).filter(
      (instance) => instance.driverKind === driver,
    );
    if (driverInstances.length === 0) return false;
    const driverInstanceIds = new Set(driverInstances.map((instance) => instance.instanceId));
    const threadIds = yield* projections
      .getRecoveryThreadIds("runtime")
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning(
            "HarnessAutoUpdater could not read active runtime threads; deferring update",
            { driver, cause },
          ).pipe(Effect.as(null)),
        ),
      );
    if (threadIds === null) return true;
    for (const threadId of threadIds) {
      const records = yield* projections
        .getThreadRecords(threadId, ["providerSessions"])
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning(
              "HarnessAutoUpdater could not read thread provider sessions; deferring update",
              { driver, threadId, cause },
            ).pipe(Effect.as(null)),
          ),
        );
      if (records === null) return true;
      const busy = records.providerSessions.some(
        (session) =>
          driverInstanceIds.has(session.providerInstanceId) &&
          session.status !== "stopped" &&
          session.status !== "error",
      );
      if (busy) return true;
    }
    return false;
  });

  const startPinnedVersion = Effect.fn("HarnessAutoUpdater.startPinnedVersion")(function* (
    installer: ManagedHarnessInstaller,
    installedVersion: string,
    pinnedVersion: string,
  ) {
    yield* Effect.logInfo("HarnessAutoUpdater reconciling pinned managed harness version", {
      driver: installer.driver,
      installedVersion,
      pinnedVersion,
    });
    yield* installer.start({ version: pinnedVersion }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("HarnessAutoUpdater failed to reconcile pinned harness", {
          driver: installer.driver,
          pinnedVersion,
          cause,
        }),
      ),
    );
  });

  const checkInstaller = Effect.fn("HarnessAutoUpdater.checkInstaller")(function* (
    installer: ManagedHarnessInstaller,
  ) {
    const initialDecision = yield* readAutoUpdateDecision(installer);
    if (initialDecision.kind === "skip") return;
    const initial = yield* installer.state;
    if (
      initial.installedVersion === null ||
      initial.source === "local" ||
      isInstallRunning(initial)
    ) {
      return;
    }

    if (initialDecision.kind === "pinned") {
      if (initial.installedVersion === initialDecision.version) return;
      if (yield* hasActiveRunsForDriver(installer.driver)) return;
      const rechecked = yield* readAutoUpdateDecision(installer);
      if (rechecked.kind === "skip") return;
      const latestState = yield* installer.state;
      if (
        latestState.installedVersion === null ||
        latestState.source === "local" ||
        isInstallRunning(latestState)
      ) {
        return;
      }
      if (rechecked.kind === "pinned") {
        if (latestState.installedVersion === rechecked.version) return;
        yield* startPinnedVersion(installer, latestState.installedVersion, rechecked.version);
        return;
      }
    }

    yield* installer.checkForUpdate();
    const refreshed = yield* installer.state;
    if (
      refreshed.installedVersion === null ||
      refreshed.source === "local" ||
      isInstallRunning(refreshed)
    ) {
      return;
    }
    const postCheckDecision = yield* readAutoUpdateDecision(installer);
    if (postCheckDecision.kind === "skip") return;
    if (postCheckDecision.kind === "pinned") {
      if (refreshed.installedVersion === postCheckDecision.version) return;
    } else {
      const latestVersion = refreshed.latestVersion ?? null;
      if (!latestVersion || !isNewerVersion(latestVersion, refreshed.installedVersion)) {
        return;
      }
    }
    if (yield* hasActiveRunsForDriver(installer.driver)) {
      yield* Effect.logDebug("HarnessAutoUpdater deferring update while driver has active runs", {
        driver: installer.driver,
        installedVersion: refreshed.installedVersion,
        targetVersion:
          postCheckDecision.kind === "pinned" ? postCheckDecision.version : refreshed.latestVersion,
      });
      return;
    }
    const finalDecision = yield* readAutoUpdateDecision(installer);
    if (finalDecision.kind === "skip") return;
    const finalState = yield* installer.state;
    if (
      finalState.installedVersion === null ||
      finalState.source === "local" ||
      isInstallRunning(finalState)
    ) {
      return;
    }
    if (finalDecision.kind === "pinned") {
      if (finalState.installedVersion === finalDecision.version) return;
      yield* startPinnedVersion(installer, finalState.installedVersion, finalDecision.version);
      return;
    }
    const latestVersion = finalState.latestVersion ?? null;
    if (!latestVersion || !isNewerVersion(latestVersion, finalState.installedVersion)) {
      return;
    }
    yield* Effect.logInfo("HarnessAutoUpdater starting background harness update", {
      driver: installer.driver,
      fromVersion: finalState.installedVersion,
      toVersion: latestVersion,
    });
    yield* installer.start().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("HarnessAutoUpdater failed to start harness update", {
          driver: installer.driver,
          latestVersion,
          cause,
        }),
      ),
    );
  });

  const runOnce = Effect.fn("HarnessAutoUpdater.runOnce")(function* () {
    const currentSettings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => null),
    );
    if (
      !currentSettings ||
      !currentSettings.enableProviderUpdateChecks ||
      !currentSettings.autoUpdateManagedHarnesses
    ) {
      return;
    }
    for (const installer of yield* providerInstallation.listInstallers) {
      yield* checkInstaller(installer).pipe(Effect.ignore({ log: true }));
    }
  });

  let started = false;
  const start = Effect.fn("HarnessAutoUpdater.start")(function* () {
    if (started) return;
    started = true;
    yield* Effect.sleep(startupDelay).pipe(
      Effect.andThen(Effect.repeat(runOnce(), Schedule.spaced(checkInterval))),
      Effect.ignoreCause,
      Effect.forkIn(scope),
    );
  });

  return HarnessAutoUpdater.of({
    start,
    runOnce: runOnce(),
  });
});

export const layer = Layer.effect(HarnessAutoUpdater, make());
