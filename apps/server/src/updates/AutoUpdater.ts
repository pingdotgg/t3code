import { ServerSelfUpdateError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import { HttpClient } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import { resolveMirrorVersion, resolveNewestVersion } from "../cli/update.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import { compareExactServiceVersions } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { holdHooksForRestart } from "../relay/HeldHooksWaker.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UpdateReadiness from "./UpdateReadiness.ts";

/**
 * Shrinks every automatic-update timer so the flow can be watched on a real machine:
 * idle 30 s, scheduled lookahead 1 min, deadline 5 min, checks every 15 s.
 */
const AUTOMATIC_UPDATE_FAST_TIMERS_ENV = "T3CODE_AUTOMATIC_UPDATE_FAST_TIMERS";

const TIMERS = {
  firstPassDelay: Duration.minutes(2),
  passInterval: Duration.minutes(1),
  releaseCheckInterval: Duration.hours(1),
  /** After this long waiting, idle time and terminals stop holding the update back. */
  deferralDeadline: Duration.hours(72),
};
const FAST_TIMERS: typeof TIMERS = {
  firstPassDelay: Duration.seconds(10),
  passInterval: Duration.seconds(15),
  releaseCheckInterval: Duration.minutes(1),
  deferralDeadline: Duration.minutes(5),
};

/** How long T3 Connect holds webhooks for a planned restart; the launcher's trial is shorter. */
const RESTART_HOOK_HOLD_SECONDS = 10 * 60;

/** Target versions a launcher rolled back or failed; kept across restarts so one is tried once. */
const SKIPPED_VERSIONS_FILE = "automatic-update-skipped";

type Target =
  | { readonly kind: "service"; readonly version: string }
  | { readonly kind: "desktop"; readonly version: string };

/**
 * Updates this server (background service) or the desktop app hosting it without interrupting
 * work: downloads as soon as a release exists, applies only when `UpdateReadiness` says a
 * restart is safe, and checks again right before the point of no return. Dev servers, `npx`
 * and foreground runs, which cannot replace themselves, are skipped.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const selfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    const desktopAppUpdate = yield* DesktopAppUpdate.DesktopAppUpdate;
    const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
    const mode =
      config.mode === "desktop"
        ? desktopAppUpdate.available
          ? ("desktop" as const)
          : null
        : launcher.managed && launcher.protocol !== undefined
          ? ("service" as const)
          : null;
    if (config.devUrl !== undefined || mode === null) return;

    const readiness = yield* UpdateReadiness.UpdateReadiness;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const policy = (yield* ManagedPolicy.ManagedPolicy).document;
    const httpClient = yield* HttpClient.HttpClient;
    const platform = yield* HostProcess.Platform;
    const arch = yield* HostProcess.Architecture;
    const environment = yield* HostProcess.Environment;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // A malformed value means the normal timers, never a server that cannot start.
    const fastTimers = yield* Config.Boolean(AUTOMATIC_UPDATE_FAST_TIMERS_ENV).pipe(
      Config.withDefault(false),
      Effect.orElseSucceed(() => false),
    );
    const timers = fastTimers ? FAST_TIMERS : TIMERS;
    const relayContext = yield* Effect.context<
      ServerEnvironment.ServerEnvironment | ServerSecretStore.ServerSecretStore
    >();
    const holdHooks = holdHooksForRestart(RESTART_HOOK_HOLD_SECONDS).pipe(
      Effect.provideContext(relayContext),
    );
    const currentVersion = packageJson.version;
    const channel = cliReleaseChannelOf(currentVersion);
    const mirror = managedUpdateMirror(policy);
    const skippedPath = path.join(config.baseDir, "runtime", SKIPPED_VERSIONS_FILE);

    const skipped = new Set(
      (yield* fs.readFileString(skippedPath).pipe(Effect.orElseSucceed(() => "")))
        .split("\n")
        .filter((line) => line.length > 0),
    );
    const skip = Effect.fn("AutoUpdater.skip")(function* (version: string, reason: string) {
      if (skipped.has(version)) return;
      skipped.add(version);
      yield* Effect.logWarning("Automatic updates will not retry this version", {
        targetVersion: version,
        reason,
      });
      yield* fs
        .writeFileString(skippedPath, [...skipped].join("\n"))
        .pipe(Effect.ignore({ log: true }));
    });
    const lastOutcome = launcher.lastOutcome;
    if (lastOutcome !== undefined && lastOutcome.status !== "committed") {
      yield* skip(lastOutcome.targetVersion, lastOutcome.reason ?? lastOutcome.status);
    }

    let staged: Target | undefined;
    let nextReleaseCheckAt = 0;
    let waitingSinceMs: number | undefined;
    let lastBlockers = "";

    const enabled = serverSettings.getSettings.pipe(
      Effect.map(
        (settings) =>
          settings.automaticUpdates &&
          managedUpdateRefusal(policy, mode === "service" ? channel : undefined) === undefined,
      ),
      Effect.orElseSucceed(() => false),
    );

    const newestServiceVersion = (
      mirror === undefined ? resolveNewestVersion(channel) : resolveMirrorVersion(mirror, channel)
    ).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Architecture, arch),
      Effect.provideService(HostProcess.Environment, environment),
    );

    /** Downloading never interrupts anything, so it runs as soon as a release exists. */
    const download = Effect.gen(function* () {
      nextReleaseCheckAt =
        (yield* Clock.currentTimeMillis) + Duration.toMillis(timers.releaseCheckInterval);
      if (mode === "desktop") {
        // The desktop app checks its own feed; a ready result means the download is on disk.
        const prepared = yield* selfUpdate
          .update({ targetVersion: currentVersion })
          .pipe(Effect.option);
        staged =
          Option.isSome(prepared) && prepared.value.targetVersion !== currentVersion
            ? { kind: "desktop", version: prepared.value.targetVersion }
            : undefined;
        return;
      }
      const version = yield* newestServiceVersion;
      if (compareExactServiceVersions(version, currentVersion) <= 0 || skipped.has(version)) {
        staged = undefined;
        return;
      }
      if (staged?.version === version) return;
      yield* Effect.logInfo("Downloading a server update in the background", {
        targetVersion: version,
      });
      yield* selfUpdate.update({ targetVersion: version, stageOnly: true });
      staged = { kind: "service", version };
    });

    const check = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      waitingSinceMs ??= now;
      const overdue = now - waitingSinceMs >= Duration.toMillis(timers.deferralDeadline);
      return yield* readiness.check("restart", { overdue });
    });

    const apply = Effect.fn("AutoUpdater.apply")(function* (target: Target) {
      const result = yield* check;
      if (!result.ready) {
        const blockers = result.blockers.map((blocker) => blocker.detail).join(" ");
        if (blockers !== lastBlockers) {
          lastBlockers = blockers;
          yield* Effect.logInfo("Automatic update is waiting", {
            targetVersion: target.version,
            blockers,
          });
        }
        return;
      }
      yield* Effect.logInfo("Installing an automatic update", { targetVersion: target.version });
      if (target.kind === "desktop") {
        // The token lives a few minutes, so prepare again now; the download is already on disk.
        const prepared = yield* selfUpdate.update({ targetVersion: currentVersion });
        if (!(yield* check).ready || prepared.desktopUpdateToken === undefined) return;
        yield* holdHooks;
        return yield* selfUpdate.commitDesktopUpdate(prepared.desktopUpdateToken);
      }
      let closed = false;
      yield* selfUpdate
        .update({ targetVersion: target.version }, (stage) =>
          stage !== "installing"
            ? Effect.void
            : // The last moment before the launcher stops this server: look once more.
              check.pipe(
                Effect.flatMap((recheck) => {
                  if (recheck.ready) return holdHooks;
                  closed = true;
                  return Effect.fail(
                    new ServerSelfUpdateError({
                      reason: "Work started before the automatic update could restart the server.",
                    }),
                  );
                }),
              ),
        )
        .pipe(
          // Anything but new work waits for the next release check instead of preflighting
          // every pass; a version the launcher rolls back is skipped at the next start.
          Effect.tapError(() =>
            Effect.sync(() => {
              if (!closed) staged = undefined;
            }),
          ),
        );
    });

    const pass = Effect.gen(function* () {
      if (!(yield* enabled)) {
        waitingSinceMs = undefined;
        return;
      }
      if ((yield* Clock.currentTimeMillis) >= nextReleaseCheckAt) yield* download;
      if (staged === undefined) {
        waitingSinceMs = undefined;
        return;
      }
      yield* apply(staged);
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Automatic update pass failed", { cause })),
      Effect.withSpan("updates.AutoUpdater.pass"),
    );

    yield* forkParked(
      Effect.sleep(timers.firstPassDelay).pipe(
        Effect.andThen(pass.pipe(Effect.repeat(Schedule.spaced(timers.passInterval)))),
      ),
    );
  }),
);
