import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpClient } from "effect/http";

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

    const check = Effect.gen(function* () {
      if (!(yield* enabled)) return;
      const targetVersion = yield* resolveNewestVersion(cliReleaseChannelOf(currentVersion)).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      if (compareExactServiceVersions(targetVersion, currentVersion) <= 0) return;
      if (yield* alreadyFailed(targetVersion)) return;
      // Downloaded first, so nothing can start working between the last look and the restart
      // while a download runs.
      yield* selfUpdate.update({ targetVersion, stageOnly: true });
      for (let poll = 0; !(yield* idle); poll += 1) {
        if (poll === IDLE_POLLS) return;
        yield* Effect.sleep(IDLE_POLL_INTERVAL);
      }
      if (!(yield* enabled)) return;
      yield* Effect.logInfo("Installing a newer release by itself.", {
        currentVersion,
        targetVersion,
      });
      yield* selfUpdate.update({ targetVersion });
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
