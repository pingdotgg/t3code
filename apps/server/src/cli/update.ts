import * as HostProcess from "@l3tools/shared/HostProcess";
import { CLI_RELEASES_PAGE_URL, cliSelfUpdateUnsupportedReason } from "@l3tools/shared/cliRelease";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag, Prompt } from "effect/cli";
import { FetchHttpClient, HttpClient } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { resolveLatestStableRelease } from "../cloud/latestRelease.ts";
import {
  ensurePinnedRuntimeInstalled,
  findPosixLauncher,
  pinnedRuntimeFailureReason,
  pinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
  prunePinnedRuntimes,
  recordPinnedRuntimeLauncher,
  resolveLauncherPath,
  writePosixLauncher,
} from "../cloud/pinnedRuntime.ts";
import {
  compareExactServiceVersions,
  decodeServiceUnit,
  SERVICE_LAUNCHER_PROTOCOL,
} from "../cloud/serviceProtocol.ts";
import { runStagedServicePreflight } from "../cloud/servicePreflight.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { hostShellWord } from "./invocation.ts";
import { createUpdateProgress } from "./updateProgress.ts";
import * as CliService from "./service.ts";

export class CliUpdateError extends Schema.TaggedError<CliUpdateError>()("CliUpdateError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

/**
 * Only a launcher that already points into this home's `runtime/versions` tree is touched; a
 * plain copy of the executable, or a launcher for some other install, is left alone. It is
 * recorded before it moves, so prune never meets a repointed launcher it does not know about.
 */
export const repointLauncher = Effect.fn("cli.update.repoint_launcher")(function* (input: {
  readonly launchedAs: string | undefined;
  readonly baseDir: string;
  readonly targetEntryPath: string;
}) {
  const path = yield* Path.Path;
  if (input.launchedAs === undefined) return Option.none<string>();
  const versionsDir = path.join(input.baseDir, "runtime", "versions");
  const launcher = yield* findPosixLauncher({ launchedAs: input.launchedAs, versionsDir });
  if (launcher === undefined) return Option.none<string>();
  yield* recordPinnedRuntimeLauncher({ baseDir: input.baseDir, launcher }).pipe(
    Effect.mapError(
      () => new CliUpdateError({ reason: `Could not record the l3 launcher at ${launcher}.` }),
    ),
  );
  yield* writePosixLauncher({
    launcher,
    executable: input.targetEntryPath,
    exclusive: false,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new CliUpdateError({ reason: `Could not repoint the l3 launcher at ${launcher}.`, cause }),
    ),
  );
  return Option.some(launcher);
});

const updateFlags = {
  ...projectLocationFlags,
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Restart the background service without asking. Required to restart it from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
};

export const updateCommand = Command.make("update", updateFlags).pipe(
  Command.withDescription(
    "Download the newest L3 Code release and switch this machine to it, including the background service when one is installed. Linux x64 only.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      return yield* runUpdate({
        baseDir: config.baseDir,
        logsDir: config.logsDir,
        databasePath: config.dbPath,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
        assumeYes: flags.yes,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            CliService.layer(config),
            ProcessRunner.layer,
            FetchHttpClient.layer,
            ManagedPolicy.layer,
          ),
        ),
      );
    }),
  ),
);

const findForegroundServer = Effect.fn("cli.update.find_foreground_server")(function* (input: {
  readonly serverRuntimeStatePath: string;
  readonly serviceInstalled: boolean;
}) {
  const state = yield* readPersistedServerRuntimeState(input.serverRuntimeStatePath);
  if (Option.isNone(state) || state.value.serviceManaged || !isProcessAlive(state.value.pid)) {
    return undefined;
  }
  if (input.serviceInstalled && (yield* belongsToBootService(state.value.pid))) return undefined;
  return state.value;
});

const belongsToBootService = Effect.fn("cli.update.belongs_to_boot_service")(function* (
  pid: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const cgroup = yield* fs.readFileString(`/proc/${pid}/cgroup`).pipe(Effect.option);
  return Option.isSome(cgroup) && cgroup.value.includes("/l3code.service");
});

export const runUpdate = Effect.fn("cli.update.run")(function* (input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly databasePath: string;
  readonly serverRuntimeStatePath: string;
  readonly assumeYes: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const service = yield* BootService.BootService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const httpClient = yield* HttpClient.HttpClient;

  const unsupported = cliSelfUpdateUnsupportedReason(platform, arch);
  if (unsupported !== undefined) return yield* new CliUpdateError({ reason: unsupported });
  const refusal = managedUpdateRefusal(policy.document);
  if (refusal !== undefined) return yield* new CliUpdateError({ reason: refusal });

  const currentVersion = packageJson.version;
  const progress = createUpdateProgress();
  progress.status("Checking for updates...");
  const latest = yield* resolveLatestStableRelease().pipe(
    Effect.mapError((error) => new CliUpdateError({ reason: error.reason, cause: error })),
    Effect.ensuring(Effect.sync(progress.finish)),
  );
  if (latest === undefined) {
    return yield* new CliUpdateError({
      reason: `No published L3 Code release was found at ${CLI_RELEASES_PAGE_URL}.`,
    });
  }
  const targetVersion = latest;

  const status = yield* service.status;
  // Service names are per user, so another home's unit belongs to a different install.
  const servesThisHome = status.installedBaseDir !== undefined && status.otherBaseDir === undefined;
  const serviceInstalled = status.supported && status.installed && servesThisHome;
  const foreground = yield* findForegroundServer({
    serverRuntimeStatePath: input.serverRuntimeStatePath,
    serviceInstalled,
  });
  const serviceVersion = serviceInstalled ? status.installedVersion : undefined;
  const executableCurrent = targetVersion === currentVersion;
  const restartPending = status.problems?.includes("restart-pending") === true;
  const serviceCurrent =
    !serviceInstalled ||
    (serviceVersion === targetVersion &&
      (executableCurrent ? status.current : (status.problems ?? []).length === 0));
  const newestInstalled =
    serviceVersion !== undefined && compareExactServiceVersions(serviceVersion, currentVersion) > 0
      ? serviceVersion
      : currentVersion;

  if (executableCurrent && serviceCurrent) {
    yield* Console.log(
      serviceVersion !== undefined
        ? `l3 and its background service are already on ${targetVersion}.`
        : `l3 is already on ${targetVersion}.`,
    );
    return;
  }
  // Never downgrade: a build newer than the latest release stays as it is.
  if (compareExactServiceVersions(targetVersion, newestInstalled) < 0) {
    yield* Console.log(
      `l3 ${newestInstalled} is newer than the latest release (${targetVersion}); nothing to update.`,
    );
    return;
  }

  const alreadyOnDisk = yield* fs
    .readFileString(pinnedRuntimePaths(path, input.baseDir, targetVersion, platform).sentinelPath)
    .pipe(
      Effect.map((sentinel) => sentinel.trim() === targetVersion),
      Effect.orElseSucceed(() => false),
    );

  progress.heading(
    executableCurrent && restartPending
      ? `The background service is still running the version before ${targetVersion}.`
      : executableCurrent
        ? `Updating the background service ${serviceVersion ?? "(unknown version)"} -> ${targetVersion}.`
        : alreadyOnDisk
          ? "Switching L3 Code"
          : "Updating L3 Code",
    executableCurrent ? "" : `${currentVersion} → ${targetVersion}`,
  );
  let restartService = false;
  if (serviceInstalled && !serviceCurrent) {
    yield* Console.log(
      "  A background service is installed for this L3 home. Restarting it interrupts anything running in it: agent turns, terminals, remote clients.",
    );
    if (input.assumeYes) {
      restartService = true;
    } else if (process.stdin.isTTY && process.stdout.isTTY) {
      restartService = yield* Prompt.run(
        Prompt.Confirm({
          message: "Restart the background service once the download is verified?",
          initial: true,
        }),
      ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    } else {
      yield* Console.log(
        "  Not a terminal, so the service keeps running its current version. Rerun with --yes to restart it now, or run `l3 service restart` later.",
      );
    }
  }

  const runtime = yield* ensurePinnedRuntimeInstalled({
    onProgress: progress.report,
    baseDir: input.baseDir,
    version: targetVersion,
    fs,
    path,
    runner,
    httpClient,
    platform,
    arch,
    // The running executable is already trusted; any other runtime must prove its download.
    runningExecutable: (yield* HostProcess.IsExecutable)
      ? yield* HostProcess.ExecutablePath
      : undefined,
    validate: (staged) =>
      runStagedServicePreflight({
        runner,
        runtime: staged,
        targetVersion,
        databasePath: input.databasePath,
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      }).pipe(
        Effect.catchTags({
          PinnedRuntimeInstallError: (error) =>
            Effect.fail(
              error.exitCode === undefined
                ? error
                : new PinnedRuntimePreflightBlockedError({
                    version: targetVersion,
                    reason: `l3@${targetVersion} could not confirm it supports this database (its check exited with code ${error.exitCode}), so l3 did not switch to it.`,
                  }),
            ),
        }),
      ),
  }).pipe(
    Effect.ensuring(Effect.sync(progress.finish)),
    Effect.catchTags({
      PinnedRuntimePreflightBlockedError: (error) =>
        Effect.fail(new CliUpdateError({ reason: error.reason })),
      PinnedRuntimeInstallError: (error) =>
        Effect.fail(
          new CliUpdateError({
            reason: pinnedRuntimeFailureReason(error, targetVersion),
            cause: error,
          }),
        ),
    }),
  );

  const launchedAs = (yield* HostProcess.IsExecutable) ? yield* resolveLauncherPath : undefined;
  const repointed = yield* repointLauncher({
    launchedAs,
    baseDir: input.baseDir,
    targetEntryPath: runtime.entryPath,
  });

  // Use today's service manager for the target version. Inside the service it hands off to
  // the target CLI, so stopping this process cannot interrupt the switch.
  let servicePlan: BootService.BootServicePlan | undefined;
  if (serviceInstalled && !serviceCurrent) {
    yield* Console.log(
      restartService
        ? "Restarting the background service..."
        : "Updating the background service...",
    );
    servicePlan = yield* BootService.BootService.pipe(
      Effect.flatMap((target) => target.install({ allowDowngrade: false, start: restartService })),
      Effect.provide(
        BootService.layer({
          baseDir: input.baseDir,
          logsDir: input.logsDir,
          cliVersion: targetVersion,
        }),
      ),
      Effect.mapError(
        (error) =>
          new CliUpdateError({
            reason: `l3@${targetVersion} is installed but the background service could not be ${restartService ? "updated" : "pointed at it"}: ${error.message}`,
          }),
      ),
    );
  }

  // A handed-off service install rewrites the unit later, while the old launcher may be stopped.
  if (servicePlan?.handedOff !== true) {
    // A stopped service's unit still names the launcher runtime it will start.
    const unit = yield* fs
      .readFile(status.unitPath)
      .pipe(Effect.map(decodeServiceUnit), Effect.option);
    yield* prunePinnedRuntimes({
      baseDir: input.baseDir,
      keep: [currentVersion, targetVersion],
      references: Option.toArray(Option.flatMapNullishOr(unit, BootService.bootServiceProgramOf)),
    });
  }

  progress.success(`Installed L3 Code ${targetVersion}`);
  yield* Console.log(
    Option.isSome(repointed)
      ? "  Run l3 to get started.\n"
      : `  Run ${hostShellWord(platform, runtime.entryPath)}\n`,
  );
  if (servicePlan?.handedOff === true) {
    yield* Console.log(
      `  Background service switching to ${targetVersion} outside this session, since this session runs inside it and disconnects when it restarts. Result: ${servicePlan.logPath}`,
    );
  } else if (servicePlan !== undefined && restartService) {
    yield* Console.log(`  Background service restarted on ${targetVersion}`);
  } else if (serviceInstalled && serviceCurrent) {
    yield* Console.log(`  Background service already on ${targetVersion}`);
  } else if (serviceInstalled) {
    // A pending restart means the service already points at serviceVersion but runs an older one.
    const running =
      serviceVersion === undefined
        ? "an unknown version"
        : restartPending
          ? `the version before ${serviceVersion}`
          : serviceVersion;
    yield* Console.log(
      `  Background service still running ${running}. Run \`l3 service restart\` when you are ready to switch it to ${targetVersion}.`,
    );
  } else if (status.installed && status.installedBaseDir === undefined) {
    yield* Console.log(
      `  A background service definition was found, but its L3 home could not be determined, so it was left unchanged. Check ${status.unitPath}.`,
    );
  } else if (status.installed && !servesThisHome) {
    yield* Console.log(
      `  The background service serves ${status.installedBaseDir} and was left unchanged.`,
    );
  }
  if (foreground !== undefined) {
    yield* Console.log(
      `  A server started by hand is still running at ${foreground.origin} (pid ${foreground.pid}). Stop it and start it again to pick up ${targetVersion}.`,
    );
  }
});
