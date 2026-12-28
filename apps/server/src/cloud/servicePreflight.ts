import { updatingTroubleshootingUrl } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import { recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import {
  BUILD_MIGRATION_HEAD,
  checkMigrationHistory,
  LATEST_DEADLINE_BREAKING_MIGRATION_ID,
} from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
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
  serviceUnitBaseDirOf,
  serviceUnitProgramOf,
  type ServiceUpdateRecord,
  type SupportedLauncherProtocol,
} from "./serviceProtocol.ts";

// A staged runtime's cold start can take over a minute on a loaded, swapping host.
const PREFLIGHT_TIMEOUT = Duration.minutes(3);
// Protocol-3 launchers from before this release roll back a trial that is not prepared
// within 2 minutes; later ones allow 30.
const FIRST_LAUNCHER_WITH_LONG_TRIAL_DEADLINE = "0.0.46-nightly.20261014.3105";
// The first nightly whose rollback both snapshots the WAL and restores under a lock.
const FIRST_LAUNCHER_WITH_SAFE_ROLLBACK = "0.1.17-nightly.20261217.6373";
// Previews share the nightlies' date and run number, but sort after every nightly.
const rollsBackSafely = (version: string) =>
  isExactServiceVersion(version) &&
  compareExactServiceVersions(
    version.replace("-preview.", "-nightly."),
    FIRST_LAUNCHER_WITH_SAFE_ROLLBACK,
  ) >= 0;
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
      /** Checking again gives the same answer until the service restarts. Clients stop offering the
          release, so it is false when a probe or read failed or the answer can change. Undefined
          from releases that predate it. */
      readonly untilRestart: boolean | undefined;
    };

/** What a trial risks under a launcher that may have a fixed deadline. Absent for a local
    `cabricode update` and under a launcher that says it waits for migrations. */
export interface ServicePreflightTrial {
  /** Updates the same T3 home from a shell on the host. */
  readonly updateCommand: string;
  /** Restarts the service of that T3 home. */
  readonly restartCommand?: string | undefined;
  /** The launcher process that would run the trial: null when it cannot be identified, undefined
      when no server asked, as for a local update from a shell with a server's context. */
  readonly runningLauncherVersion?: string | null | undefined;
  /** The launcher a service restart would start, when the service runs this T3 home. */
  readonly nextLauncherVersion?: string | undefined;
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
}): ServicePreflightResult {
  const version = input.version ?? packageJson.version;
  const { launcherProtocol } = input;
  if (!isSupportedLauncherProtocol(launcherProtocol)) {
    return {
      status: "blocked",
      version,
      // A stale `t3` earlier on PATH (an old npm/nvm global) makes `t3 service install`
      // reinstall itself and report success, so name the exact install and the path check.
      reason: [
        `The installed service launcher speaks protocol ${launcherProtocol}, but t3@${version} requires protocol ${SERVICE_LAUNCHER_PROTOCOL}.`,
        `On the server machine, install this exact CLI: \`curl -fsSL https://raw.githubusercontent.com/ElCabrii/CabriCode/main/scripts/install.sh | T3CODE_VERSION=${version} sh\`.`,
        `Check that \`cabricode --version\` prints ${version} and that \`which -a cabricode\` lists no older copy (such as an npm or nvm install) first, then run \`~/.local/bin/cabricode service install\` (the installer's default path).`,
        "Updating the desktop app does not update this CLI, and `cabricode service update` only repairs the service with whichever CLI runs it.",
      ].join(" "),
      untilRestart: true,
    };
  }

  const { trial } = input;
  const running = trial?.runningLauncherVersion;
  if (
    trial !== undefined &&
    running !== undefined &&
    (running === null || !rollsBackSafely(running))
  ) {
    // A launcher probe that timed out can succeed on the next try.
    const untilRestart = running !== null;
    const moreInfo = `More info: ${updatingTroubleshootingUrl("update-refused-old-service-launcher")}`;
    // A committed remote update already repointed the service; only its old launcher still runs.
    // The command comes first because web cuts long errors short.
    if (trial.restartCommand && rollsBackSafely(trial.nextLauncherVersion ?? "")) {
      return {
        status: "blocked",
        version,
        reason: `Run \`${trial.restartCommand}\` on the server, then update again. The service still runs an old launcher; nothing was changed. ${moreInfo}`,
        untilRestart,
      };
    }
    return {
      status: "blocked",
      version,
      reason: [
        running === null
          ? "Could not verify that the running service launcher can update safely."
          : `The running t3@${running} service launcher cannot update safely.`,
        "Update manually on the server; nothing was changed.",
        moreInfo,
      ].join(" "),
      untilRestart,
    };
  }

  const recorded = recordedMigrations(input.databasePath);
  if (recorded === null) {
    return {
      status: "blocked",
      version,
      reason: `Could not read this database to confirm t3@${version} supports it.`,
      untilRestart: false,
    };
  }
  if ("message" in recorded) {
    return { status: "blocked", version, reason: recorded.message, untilRestart: false };
  }
  const { reason, latest = 0 } = checkMigrationHistory(recorded);
  if (reason) return { status: "blocked", version, reason, untilRestart: true };

  if (trial === undefined || latest >= BUILD_MIGRATION_HEAD) {
    return { status: "ready", version, launcherProtocol };
  }
  const { launcherVersion, lastUpdate, liveBytes } = trial;
  const runLocally = [
    "Nothing was stopped or changed.",
    `On the server machine, in a terminal outside CabriCode, stop the service, copy ${input.databasePath} and any -wal and -shm files beside it (this way makes no backup), then run \`${trial.updateCommand}\`.`,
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
      untilRestart: true,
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
      untilRestart: true,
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
      untilRestart: false,
    };
  }

  return { status: "ready", version, launcherProtocol };
}

/** The version of the launcher process whose server runs this command: undefined when the caller is
    not a server, as for a local `cabricode update`, and null when it is one whose launcher cannot be told.
    A committed update repoints the unit while the old launcher keeps running. */
export const runningLauncherVersion = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const fs = yield* FileSystem.FileSystem;
  const versionOf = (program: string | undefined) =>
    program?.match(/[\\/]versions[\\/]([^\\/]+)[\\/]t3(?:\.exe)?(?: \(deleted\))?$/i)?.[1] ?? null;
  const parentPid = process.ppid;
  if (platform === "linux") {
    // Linux servers can spawn preflight through their long-lived process launcher.
    let pid = String(parentPid);
    for (let fromServer = false; ; fromServer = true) {
      const command = (yield* fs.readFileString(`/proc/${pid}/cmdline`)).split("\0")[1];
      if (command === "__service-launcher") {
        return versionOf(yield* fs.readLink(`/proc/${pid}/exe`));
      }
      if (command !== "__process-launcher" && command !== "serve") {
        return fromServer ? null : undefined;
      }
      const status = yield* fs.readFileString(`/proc/${pid}/status`);
      const parent = /^PPid:\s*(\d+)$/m.exec(status)?.[1];
      if (!parent) return null;
      pid = parent;
    }
  }
  const runner = yield* ProcessRunner.make();
  if (platform === "win32") {
    const result = yield* runner.run({
      command: windowsPowerShellPath(env),
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$s = Get-CimInstance Win32_Process -Filter 'ProcessId=${parentPid}'; if ($s.CommandLine -match '\\sserve\\s*$') { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $s.ParentProcessId); if ($p.CommandLine -match '\\s\\W?__service-launcher\\b') { $p.ExecutablePath } } elseif ($s.CommandLine) { 'other' }`,
      ],
      // A cold PowerShell start on a busy machine takes several seconds.
      timeout: Duration.seconds(20),
    });
    const program = result.stdout.trim();
    return program === "other" ? undefined : versionOf(program);
  }
  const ps = (...args: ReadonlyArray<string>) =>
    runner
      .run({ command: "/bin/ps", args, timeout: Duration.seconds(5) })
      .pipe(Effect.map(({ stdout }) => stdout.trim()));
  const caller = yield* ps("-ww", "-o", "command=", "-p", String(parentPid));
  if (caller === "") return null;
  if (!caller.endsWith(" serve")) return undefined;
  const pid = yield* ps("-o", "ppid=", "-p", String(parentPid));
  if (!/^\d+$/.test(pid)) return null;
  const command = yield* ps("-ww", "-o", "command=", "-p", pid);
  const launchedAs = /^(.*?) __service-launcher(?: |$)/.exec(command)?.[1];
  if (launchedAs === undefined) return null;

  // The path it was started by can be a link, so ask which files the process maps.
  const images = yield* runner.run({
    command: "/usr/sbin/lsof",
    args: ["-a", "-p", pid, "-d", "txt", "-Fin"],
    timeout: Duration.seconds(5),
  });
  const image = images.stdout
    .split(/^f/m)
    .map((file) => ({ ino: /^i(\d+)$/m.exec(file)?.[1], name: /^n(.*)$/m.exec(file)?.[1] }))
    .find(({ name }) => name && /\/runtime\/(?:versions\/[^/]+|launcher)\/t3$/.test(name));
  const program = image?.name ?? launchedAs;
  if (!program.endsWith("/runtime/launcher/t3")) return versionOf(program);

  const probe = yield* runner.run({
    command: program,
    args: ["--version"],
    env: { FORCE_COLOR: "0" },
    timeout: Duration.seconds(5),
  });
  const { ino } = yield* fs.stat(program);
  if (probe.code === 0 && Option.isSome(ino) && image?.ino === String(ino.value)) {
    return probe.stdout.trim().replace(/^[a-z0-9]+ v/, "");
  }
  // An update replaced the file under the running launcher, as every remote update does. Its own
  // PATH normally names the runtime it was installed from, and remote updates only move forward.
  // That can be too new after a downgrade without a restart, or for a launcher started by hand,
  // but refusing here would also refuse the next remote update of a normal service.
  const launched = yield* ps("-E", "-ww", "-o", "command=", "-p", pid);
  const path = / PATH=(.*?)(?= [A-Za-z_][A-Za-z0-9_]*=|$)/.exec(launched)?.[1]?.split(":") ?? [];
  const versions = yield* fs.realPath(program.replace(/launcher\/t3$/, "versions"));
  const installed = new Set<string>();
  for (const directory of path) {
    const [, parent, version] = /^(.*\/versions)\/([^/]+)\/?$/.exec(directory) ?? [];
    if (parent === undefined || version === undefined) continue;
    // The home can be reached through a link, and the runtime itself may be pruned.
    const real = yield* fs.realPath(parent).pipe(Effect.orElseSucceed(() => parent));
    if (real === versions) installed.add(version);
  }
  const [oldest = ""] = installed.size === 1 ? installed : [];
  return oldest === "" ? null : oldest;
}).pipe(
  Effect.orElseSucceed(() => null),
  Effect.map((version) =>
    typeof version === "string" && !isExactServiceVersion(version) ? null : version,
  ),
  Effect.withSpan("cloud.service_preflight.running_launcher_version"),
);

/** The version of the launcher the installed service definition starts next, which can be newer than
    the running one. With `baseDir`, only when the service runs that T3 home. */
export const installedLauncherVersion = Effect.fn(
  "cloud.service_preflight.installed_launcher_version",
)(function* (baseDir?: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const unitPath = yield* bootServiceUnitPath();
  if (unitPath === undefined) return undefined;
  const unit = yield* fs.readFile(unitPath).pipe(
    Effect.map(decodeServiceUnit),
    Effect.orElseSucceed(() => undefined),
  );
  if (unit === undefined) return undefined;
  const program = serviceUnitProgramOf(unit);
  if (program === undefined) return undefined;
  if (baseDir !== undefined) {
    const unitBaseDir = serviceUnitBaseDirOf(unit);
    if (unitBaseDir === undefined) return undefined;
    const canonical = (value: string) =>
      fs.realPath(value).pipe(Effect.orElseSucceed(() => path.resolve(value)));
    if ((yield* canonical(unitBaseDir)) !== (yield* canonical(baseDir))) return undefined;
  }
  const directory = path.dirname(program);
  if (path.basename(directory) !== "launcher") return path.basename(directory);
  // A macOS launch agent runs a copy at a fixed path; the file beside it names its version.
  return yield* fs.readFileString(path.join(directory, ".install-complete")).pipe(
    Effect.map((version) => version.trim()),
    Effect.orElseSucceed(() => undefined),
  );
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
    return {
      status: "blocked",
      version: record.version,
      reason: record.reason,
      untilRestart: typeof record.untilRestart === "boolean" ? record.untilRestart : undefined,
    };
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
        untilRestart: preflight.untilRestart,
      });
    }
  },
);
