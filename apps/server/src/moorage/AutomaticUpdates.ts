import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpClient } from "effect/http";

import { ServerSelfUpdateError } from "@t3tools/contracts";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";

import packageJson from "../../package.json" with { type: "json" };
import { hasActiveWork } from "../background/KeepAwake.ts";
import { resolveNewestVersion } from "../cli/update.ts";
import * as SelfUpdate from "../cloud/selfUpdate.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import {
  compareExactServiceVersions,
  parseServiceState,
  SERVICE_STATE_FILE,
} from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";

const FIRST_CHECK_DELAY = Duration.minutes(1);
const CHECK_INTERVAL = Duration.minutes(10);
const IDLE_POLL_INTERVAL = Duration.seconds(15);
// Then the next check runs, which may find a newer release than the one waiting.
const IDLE_POLLS = 120;

/**
 * Installs a newer release by itself, through the same update as the Update server button: the
 * launcher backs the database up, tries the release and returns to the old one if it does not start.
 * Only the launcher can do that, so a server started any other way never updates itself.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
    if (!launcher.managed) return;
    const selfUpdate = yield* SelfUpdate.ServerSelfUpdate;
    const settings = yield* Settings.ServerSettingsService;
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sql = yield* SqlClient.SqlClient;
    const httpClient = yield* HttpClient.HttpClient;
    const currentVersion = packageJson.version;
    const statePath = path.join(config.baseDir, "runtime", SERVICE_STATE_FILE);

    const enabled = settings.getSettings.pipe(Effect.map((value) => value.automaticServerUpdates));
    // Trying a release that did not start again would restart the server at every check.
    const alreadyFailed = (version: string) =>
      fs.readFileString(statePath).pipe(
        Effect.map((text) => parseServiceState(text)?.update),
        Effect.map(
          (update) =>
            update?.targetVersion === version &&
            (update.status === "rolled-back" || update.status === "failed"),
        ),
        Effect.orElseSucceed(() => false),
      );
    const idle = hasActiveWork.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.map((busy) => !busy),
    );

    // The update checks the downloaded release against the database before it stops the server, which
    // takes long enough for an agent to start. "installing" is reported right before the stop.
    const installUnlessBusy = Effect.fn("AutomaticUpdates.installUnlessBusy")(function* (
      targetVersion: string,
    ) {
      const stopped = yield* Ref.make(false);
      return yield* selfUpdate
        .update({ targetVersion }, (stage) =>
          stage !== "installing"
            ? Effect.void
            : Effect.gen(function* () {
                if (yield* idle.pipe(Effect.orElseSucceed(() => false))) {
                  yield* Effect.logInfo("Installing a newer release by itself.", {
                    currentVersion,
                    targetVersion,
                  });
                  return;
                }
                yield* Ref.set(stopped, true);
                return yield* new ServerSelfUpdateError({ reason: "An agent started working." });
              }),
        )
        .pipe(
          Effect.as(true),
          Effect.catchIf(
            () => true,
            (error) =>
              Ref.get(stopped).pipe(
                Effect.flatMap((busy) => (busy ? Effect.succeed(false) : Effect.fail(error))),
              ),
          ),
        );
    });

    const check = Effect.gen(function* () {
      if (!(yield* enabled)) return;
      const targetVersion = yield* resolveNewestVersion(cliReleaseChannelOf(currentVersion)).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      if (compareExactServiceVersions(targetVersion, currentVersion) <= 0) return;
      if (yield* alreadyFailed(targetVersion)) return;
      // Downloaded first, so the wait for the agents is all that is left.
      yield* selfUpdate.update({ targetVersion, stageOnly: true });
      for (let poll = 0; poll < IDLE_POLLS; poll += 1) {
        if (yield* idle) {
          if (!(yield* enabled)) return;
          if (yield* installUnlessBusy(targetVersion)) return;
        }
        yield* Effect.sleep(IDLE_POLL_INTERVAL);
      }
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Automatic update check failed", { cause })),
    );

    yield* forkParked(
      Effect.sleep(FIRST_CHECK_DELAY).pipe(
        Effect.andThen(Effect.repeat(check, Schedule.spaced(CHECK_INTERVAL))),
      ),
    );
  }),
);
