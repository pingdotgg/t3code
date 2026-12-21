import { cliInstallVersionCommand, isForkOrPrBuildVersion } from "@t3tools/shared/cliRelease";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import { recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import {
  BUILD_MIGRATION_HEAD,
  checkMigrationHistory,
  LATEST_DEADLINE_BREAKING_MIGRATION_ID,
} from "../persistence/Migrations.ts";
import { mncodeMigrationManifest } from "../persistence/MncodeMigrations.ts";
import type * as ProcessRunner from "../processRunner.ts";
import { bootServiceUnitPath } from "./bootService.ts";
import {
  pinnedRuntimeCommand,
  PinnedRuntimeInstallError,
  type PinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
} from "./pinnedRuntime.ts";
import {
  compareExactServiceVersions,
  decodeServiceUnit,
  isExactServiceVersion,
  isSupportedLauncherProtocol,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  serviceUnitProgramOf,
  type ServiceUpdateRecord,
  type SupportedLauncherProtocol,
} from "./serviceProtocol.ts";

// A staged runtime's cold start can take over a minute on a loaded, swapping host.
const PREFLIGHT_TIMEOUT = Duration.minutes(3);
// Protocol-3 launchers from before this release roll back a trial that is not prepared
// within 2 minutes; later ones allow 30.
const FIRST_LAUNCHER_WITH_LONG_TRIAL_DEADLINE = "0.0.46-nightly.20261014.3105";
const decodePreflightJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export type ServicePreflightResult =
  | {
      readonly status: "ready";
      readonly version: string;
      /** The launcher protocol the server named; it accepts no other in reply. */
      readonly launcherProtocol: SupportedLauncherProtocol;
    }
  | {
      readonly status: "blocked";
      readonly version: string;
      readonly reason: string;
    };

/** What a trial risks under a launcher that may have a fixed deadline. Absent for a local
    `t3 update` and under a launcher that says it waits for migrations. */
export interface ServicePreflightTrial {
  /** Updates the same mncode home from a shell on the host. */
  readonly updateCommand: string;
  /** The runtime a protocol-3 launcher was installed from. */
  readonly launcherVersion?: string | undefined;
  /** The outcome of this launcher's last update, from its context. */
  readonly lastUpdate?: ServiceUpdateRecord | undefined;
  /** Pages in use times page size; undefined when the database cannot be measured. */
  readonly liveBytes?: number | undefined;
  /** How much of the database stays cached during the trial: the Linux prefetch's budget. The
      macOS prefetch reads less up front, but the first scan caches the rest if it fits. */
  readonly cacheBytes: number;
}

// The one measured trial outside memory ran over 36 s per GiB and was killed unfinished, so at
// this size it nears the 30-minute deadline with steps left, and slower disks are common. A wrong
// refusal costs one command on the host; a wrong acceptance, half an hour down and every session.
const LARGE_DATABASE_BYTES = 32 * 1024 ** 3;

export function runServicePreflight(input: {
  readonly databasePath: string;
  readonly launcherProtocol: number;
  readonly trial?: ServicePreflightTrial | undefined;
  readonly version?: string;
  readonly platform?: NodeJS.Platform;
}): ServicePreflightResult {
  const version = input.version ?? packageJson.version;
  const { launcherProtocol } = input;
  if (!isSupportedLauncherProtocol(launcherProtocol)) {
    const platform = input.platform === "win32" ? "win32" : "posix";
    const installCommand = isForkOrPrBuildVersion(version)
      ? cliInstallVersionCommand(version, { platform })
      : `curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION=${version} sh`;
    return {
      status: "blocked",
      version,
      // A stale `mn` earlier on PATH (an old npm/nvm global) makes `mn service install`
      // reinstall itself and report success, so name the exact install and the path check.
      reason: [
        `The installed service launcher speaks protocol ${launcherProtocol}, but mn@${version} requires protocol ${SERVICE_LAUNCHER_PROTOCOL}.`,
        `On the server machine, install this exact CLI: \`${installCommand}\`.`,
        `Check that \`mn --version\` prints ${version} and that \`which -a mn\` lists no older mn (such as an npm or nvm install) first, then run \`~/.local/bin/mn service install\` (the installer's default path).`,
        "Updating the desktop app does not update this CLI, and `mn service update` only repairs the service with whichever CLI runs it.",
      ].join(" "),
    };
  }

  const recorded = recordedMigrations(input.databasePath);
  if (recorded === null) {
    return {
      status: "blocked",
      version,
      reason: `Could not read this database to confirm t3@${version} supports it.`,
    };
  }
  if ("message" in recorded) return { status: "blocked", version, reason: recorded.message };
  const { reason, latest = 0 } = checkMigrationHistory(recorded);
  if (reason) return { status: "blocked", version, reason };

  const forkRecorded = recordedMigrations(input.databasePath, "mncode_migrations");
  if (forkRecorded === null) {
    return {
      status: "blocked",
      version,
      reason: `Could not read the fork migration history to confirm t3@${version} supports it.`,
    };
  }
  if ("message" in forkRecorded) {
    return { status: "blocked", version, reason: forkRecorded.message };
  }
  const forkNames = new Map<number, string>(mncodeMigrationManifest);
  for (const { id, name } of forkRecorded) {
    const expected = forkNames.get(id);
    if (expected !== undefined && name !== expected) {
      return {
        status: "blocked",
        version,
        reason: `Fork migration ${id} is recorded as "${name}" but t3@${version} expects "${expected}". Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }

  const { trial } = input;
  if (trial === undefined || latest >= BUILD_MIGRATION_HEAD) {
    return { status: "ready", version, launcherProtocol };
  }
  const { launcherVersion, lastUpdate, liveBytes } = trial;
  const runLocally = [
    "Nothing was stopped or changed.",
    `On the server machine, in a terminal outside mncode, stop the service, copy ${input.databasePath} and any -wal and -shm files beside it (this way makes no backup), then run \`${trial.updateCommand}\`.`,
    "It has no time limit, and the server is down until the upgrade ends.",
    "It also starts a current launcher, which waits while the database upgrades, so later updates can run from the app.",
  ];
  if (
    launcherProtocol === 3 &&
    launcherVersion !== undefined &&
    isExactServiceVersion(launcherVersion) &&
    compareExactServiceVersions(launcherVersion, FIRST_LAUNCHER_WITH_LONG_TRIAL_DEADLINE) < 0
  ) {
    return {
      status: "blocked",
      version,
      reason: [
        `The background service still runs the service launcher from t3@${launcherVersion}, which rolls an update back if it is not ready within 2 minutes.`,
        `t3@${version} has database migrations to run, and they can take longer than that.`,
        ...runLocally,
      ].join(" "),
    };
  }
  if (lastUpdate?.status === "rolled-back" && lastUpdate.reason === "prepared-timeout") {
    return {
      status: "blocked",
      version,
      reason: [
        "The last update from the app was rolled back because the server was not ready in time.",
        `The background service's launcher does not confirm that it waits for a long database upgrade, so t3@${version} could be rolled back the same way.`,
        ...runLocally,
      ].join(" "),
    };
  }
  if (
    latest < LATEST_DEADLINE_BREAKING_MIGRATION_ID &&
    liveBytes !== undefined &&
    liveBytes > LARGE_DATABASE_BYTES &&
    liveBytes > trial.cacheBytes
  ) {
    return {
      status: "blocked",
      version,
      reason: [
        `Upgrading this ${Math.round(liveBytes / 1024 ** 3)} GiB database to t3@${version} is likely to take more than 30 minutes.`,
        "The background service's launcher does not confirm that it waits that long, so the update could be rolled back.",
        ...runLocally,
      ].join(" "),
    };
  }

  return { status: "ready", version, launcherProtocol };
}

/** The version of the launcher runtime the installed service definition starts. A remote update
    never replaces it. */
export const installedLauncherVersion = Effect.fn(
  "cloud.service_preflight.installed_launcher_version",
)(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const unitPath = yield* bootServiceUnitPath();
  if (unitPath === undefined) return undefined;
  const program = yield* fs.readFile(unitPath).pipe(
    Effect.map((bytes) => serviceUnitProgramOf(decodeServiceUnit(bytes))),
    Effect.orElseSucceed(() => undefined),
  );
  return program === undefined ? undefined : path.basename(path.dirname(program));
});

function decodeServicePreflightResult(
  value: unknown,
  launcherProtocol: SupportedLauncherProtocol,
): ServicePreflightResult | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.status === "ready" &&
    record.launcherProtocol === launcherProtocol &&
    typeof record.version === "string"
  ) {
    return { status: "ready", version: record.version, launcherProtocol };
  }
  if (
    record.status === "blocked" &&
    typeof record.version === "string" &&
    typeof record.reason === "string"
  ) {
    return { status: "blocked", version: record.version, reason: record.reason };
  }
  return undefined;
}

/** Asks a staged runtime whether it can run on this database under this launcher protocol. */
export const runStagedServicePreflight = Effect.fn("cloud.service_preflight.run_staged")(
  function* (input: {
    readonly runner: ProcessRunner.ProcessRunner["Service"];
    readonly runtime: PinnedRuntimePaths;
    readonly targetVersion: string;
    readonly databasePath: string;
    readonly launcherProtocol?: SupportedLauncherProtocol;
  }) {
    // Local installs bring their own launcher. Older builds may predate protocol 4,
    // but every stable release since 0.0.43 accepts 3.
    const launcherProtocol =
      input.launcherProtocol ??
      (compareExactServiceVersions(input.targetVersion, packageJson.version) < 0
        ? 3
        : SERVICE_LAUNCHER_PROTOCOL);
    const step = "running the staged service preflight";
    const command = pinnedRuntimeCommand(input.runtime);
    const result = yield* input.runner
      .run({
        command: command.command,
        // A shell inside the service inherits its launcher's context, but a local install is no
        // trial under that launcher.
        ...(input.launcherProtocol === undefined
          ? { env: { [SERVICE_LAUNCHER_CONTEXT_ENV]: "" } }
          : {}),
        args: [
          ...command.args,
          "__service-preflight",
          "--database-path",
          input.databasePath,
          "--launcher-protocol",
          String(launcherProtocol),
        ],
        timeout: PREFLIGHT_TIMEOUT,
      })
      .pipe(Effect.mapError((cause) => new PinnedRuntimeInstallError({ step, cause })));
    if (result.code !== 0) {
      return yield* new PinnedRuntimeInstallError({
        step,
        exitCode: Number(result.code),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    }
    const parsed = yield* decodePreflightJson(result.stdout.trim()).pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({ step: "decoding the staged service preflight", cause }),
      ),
    );
    const preflight = decodeServicePreflightResult(parsed, launcherProtocol);
    if (preflight === undefined || preflight.version !== input.targetVersion) {
      return yield* new PinnedRuntimeInstallError({
        step: "verifying the staged service preflight",
      });
    }
    if (preflight.status === "blocked") {
      return yield* new PinnedRuntimePreflightBlockedError({
        version: input.targetVersion,
        reason: preflight.reason,
      });
    }
  },
);
