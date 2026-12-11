import { ServerSelfUpdateError } from "@t3tools/contracts";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";

import packageJson from "../../package.json" with { type: "json" };
import { resolveMirrorVersion, resolveNewestVersion } from "../cli/update.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import { compareExactServiceVersions } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import { holdHooksForRestart } from "../relay/HeldHooksWaker.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UpdateReadiness from "./UpdateReadiness.ts";
import { automaticUpdateTimers } from "./updateTimers.ts";

/** How long T3 Connect holds webhooks for a planned restart; the launcher's trial is shorter. */
const RESTART_HOOK_HOLD_SECONDS = 10 * 60;

/** Target versions a launcher rolled back or failed; kept across restarts so one is tried once. */
const SKIPPED_VERSIONS_FILE = "automatic-update-skipped";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const selfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    const desktopAppUpdate = yield* DesktopAppUpdate.DesktopAppUpdate;
    const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
    const desktop = config.mode === "desktop";
    const supported = desktop
      ? config.desktopAppUpdate === true && desktopAppUpdate.available
      : launcher.managed && launcher.protocol !== undefined;
    if (config.devUrl !== undefined || !supported) return;

    const readiness = yield* UpdateReadiness.UpdateReadiness;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const policy = (yield* ManagedPolicy.ManagedPolicy).document;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const timers = yield* automaticUpdateTimers;
    const holdHooks = holdHooksForRestart(RESTART_HOOK_HOLD_SECONDS);
    const relayContext = yield* Effect.context<Effect.Services<typeof holdHooks>>();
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

    let staged: string | undefined;
    let nextReleaseCheckAt = 0;
    let waitingSinceMs: number | undefined;
    let lastBlockers = "";

    const enabled = serverSettings.getSettings.pipe(
      Effect.map(
        (settings) =>
          settings.automaticUpdates &&
          managedUpdateRefusal(policy, desktop ? undefined : channel) === undefined,
      ),
      Effect.orElseSucceed(() => false),
    );

    const download = Effect.gen(function* () {
      nextReleaseCheckAt =
        (yield* Clock.currentTimeMillis) + Duration.toMillis(timers.releaseCheckInterval);
      if (desktop) {
        // The desktop app checks its own feed; a ready result means the download is on disk.
        const prepared = yield* selfUpdate
          .update({ targetVersion: currentVersion })
          .pipe(Effect.option);
        staged =
          Option.isSome(prepared) && prepared.value.targetVersion !== currentVersion
            ? prepared.value.targetVersion
            : undefined;
        return;
      }
      const version = yield* mirror === undefined
        ? resolveNewestVersion(channel)
        : resolveMirrorVersion(mirror, channel);
      if (compareExactServiceVersions(version, currentVersion) <= 0 || skipped.has(version)) {
        staged = undefined;
        return;
      }
      if (staged === version) return;
      yield* Effect.logInfo("Downloading a server update in the background", {
        targetVersion: version,
      });
      yield* selfUpdate.update({ targetVersion: version, stageOnly: true });
      staged = version;
    });

    const check = Effect.fn("AutoUpdater.check")(function* (final: boolean) {
      const now = yield* Clock.currentTimeMillis;
      waitingSinceMs ??= now;
      const overdue = now - waitingSinceMs >= Duration.toMillis(timers.deferralDeadline);
      return yield* readiness.blockers({ overdue, final });
    });

    const logWaiting = (targetVersion: string, blockers: string) =>
      Effect.suspend(() => {
        if (blockers === lastBlockers) return Effect.void;
        lastBlockers = blockers;
        return Effect.logInfo("Automatic update is waiting", {
          targetVersion,
          blockers,
        });
      });

    /**
     * The decision to restart, made after every await that precedes the handoff (the relay hold
     * included). The caller hands off right after it; a hold left behind only matters if the
     * server goes offline before it lapses, when holding is what we want anyway.
     */
    const decideToRestart = Effect.gen(function* () {
      yield* holdHooks.pipe(Effect.provideContext(relayContext));
      if (!(yield* enabled)) return false;
      return (yield* check(true)).length === 0 && (yield* enabled);
    });

    const apply = Effect.fn("AutoUpdater.apply")(function* (targetVersion: string) {
      const blockers = yield* check(false);
      if (blockers.length > 0) return yield* logWaiting(targetVersion, blockers.join(" "));
      if (desktop) {
        // The token lives a few minutes, so prepare again now; the download is already on disk.
        const result = yield* selfUpdate
          .update({ targetVersion: currentVersion, automatic: true })
          .pipe(Effect.result);
        if (Result.isFailure(result)) {
          return yield* logWaiting(targetVersion, result.failure.reason);
        }
        const prepared = result.success;
        if (prepared.desktopUpdateToken === undefined || !(yield* decideToRestart)) return;
        yield* Effect.logInfo("Installing an automatic update", { targetVersion });
        return yield* selfUpdate
          .commitDesktopUpdate(prepared.desktopUpdateToken, undefined, true)
          .pipe(Effect.catch((error) => logWaiting(targetVersion, error.reason)));
      }
      yield* Effect.logInfo("Installing an automatic update", { targetVersion });
      const deferred = new ServerSelfUpdateError({
        reason:
          "Work started, or automatic updates were turned off, before the server could restart.",
      });
      const beforeRestart = Effect.gen(function* () {
        if (!(yield* decideToRestart)) return yield* deferred;
      });
      const result = yield* selfUpdate
        .update({ targetVersion }, (stage) =>
          stage === "installing" ? beforeRestart : Effect.void,
        )
        .pipe(Effect.result);
      if (Result.isFailure(result)) {
        // Keep a deferred download. Other failures wait for the next release check.
        if (result.failure !== deferred) staged = undefined;
        return yield* result.failure;
      }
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
