import { isManagedDriverAllowed, type ProviderDriverKind } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as FxInstallation from "./FxInstallation.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

const STARTUP_DELAY = Duration.seconds(60);
const CHECK_INTERVAL = Duration.hours(4);

/** Updates the CLIs T3 Code installed itself, a few times a day, while no session uses them. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const installers = [
      yield* CodexInstallation.CodexInstallation,
      yield* AntigravityInstallation.AntigravityInstallation,
      yield* FxInstallation.FxInstallation,
    ];
    const settings = yield* ServerSettings.ServerSettingsService;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const projections = yield* ProjectionStore.ProjectionStoreV2;

    // The only "is it safe now" decision: no live session of this driver. Unreadable state defers.
    const isSafeToUpdate = Effect.fn("HarnessAutoUpdater.isSafeToUpdate")(
      function* (driver: ProviderDriverKind) {
        const ids = new Set(
          (yield* instances.listInstances)
            .filter((instance) => instance.driverKind === driver)
            .map((instance) => instance.instanceId),
        );
        for (const threadId of yield* projections.getRecoveryThreadIds("runtime")) {
          const { providerSessions } = yield* projections.getThreadRecords(threadId, [
            "providerSessions",
          ]);
          if (
            providerSessions.some(
              (session) =>
                ids.has(session.providerInstanceId) &&
                session.status !== "stopped" &&
                session.status !== "error",
            )
          ) {
            return false;
          }
        }
        return true;
      },
      Effect.orElseSucceed(() => false),
    );

    const updateIfNewer = Effect.fn("HarnessAutoUpdater.updateIfNewer")(function* (
      installer: (typeof installers)[number],
    ) {
      yield* installer.checkForUpdate;
      const state = yield* installer.state;
      const enabled = (yield* instances.listInstances).some(
        (instance) => instance.driverKind === state.driver && instance.enabled,
      );
      if (
        !enabled ||
        state.source !== "managed" ||
        state.phase === "downloading" ||
        state.phase === "extracting" ||
        state.phase === "verifying" ||
        state.installedVersion === null ||
        state.version === null ||
        state.version === state.installedVersion ||
        !isManagedDriverAllowed(settings.managedPolicy, state.driver) ||
        !(yield* isSafeToUpdate(state.driver))
      ) {
        return;
      }
      yield* Effect.logInfo("updating managed CLI", {
        driver: state.driver,
        from: state.installedVersion,
        to: state.version,
      });
      yield* installer.start;
    });

    const runOnce = settings.getSettings.pipe(
      Effect.flatMap((current) =>
        current.enableProviderUpdateChecks && current.autoUpdateManagedHarnesses
          ? Effect.forEach(installers, (installer) =>
              updateIfNewer(installer).pipe(Effect.ignore({ log: true })),
            )
          : Effect.void,
      ),
      Effect.ignore,
    );

    yield* Effect.sleep(STARTUP_DELAY).pipe(
      Effect.andThen(Effect.repeat(runOnce, Schedule.spaced(CHECK_INTERVAL))),
      Effect.forkScoped,
    );
  }),
);
