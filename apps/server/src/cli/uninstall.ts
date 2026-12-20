// oxlint-disable effecttsgo/node-builtin-import -- the Windows cleanup child must outlive this process, and scoped ChildProcess kills children on exit
// Windows cleanup must outlive this executable to delete its directory; scoped ChildProcess kills children on exit.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag, Prompt } from "effect/cli";

import * as BootService from "../cloud/bootService.ts";
import {
  findPosixLauncher,
  generatedWindowsShimTarget,
  isVersionExecutable,
  launcherOwnsVersionsDir,
  pinnedRuntimeVersionsDir,
  readPosixLauncherTarget,
  resolveLauncherPath,
} from "../cloud/pinnedRuntime.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as CliService from "./service.ts";
import * as ProcessRunner from "../processRunner.ts";
import { awaitDetachedSpawn } from "../process/windowsVerbatimSpawn.ts";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import {
  buildWslRuntimeRemoveScript,
  WSL_RUNTIME_CACHE_DIRECTORY,
  WSL_RUNTIME_CACHE_IN_USE_EXIT_CODE,
  WSL_RUNTIME_CACHE_LINKED_KEPT_EXIT_CODE,
} from "@t3tools/shared/wslRuntimeCache";
import { findWindowsShim } from "./update.ts";

export class CliUninstallError extends Schema.TaggedError<CliUninstallError>()(
  "CliUninstallError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface UninstallPlan {
  readonly service: boolean;
  readonly otherHomeService: string | undefined;
  /** The unit of an installed service whose T3 home could not be read. */
  readonly unknownHomeService: string | undefined;
  readonly versionsDir: string;
  readonly launchers: ReadonlyArray<string>;
  readonly runtimeDir: string | undefined;
  /** The runtimes the desktop app staged for its WSL backend; they go only with a t3 install. */
  readonly wslRuntimeDir: string | undefined;
  readonly userdataDir: string;
}

/** Delete only launchers targeting this home's runtime/versions. */
export const findOwnedLauncher = Effect.fn("cli.uninstall.find_launcher")(function* (input: {
  readonly launchedAs: string | undefined;
  readonly versionsDir: string;
}) {
  const platform = yield* HostProcess.Platform;
  if (input.launchedAs === undefined) return undefined;
  if (platform === "win32") {
    const shimPath = yield* findWindowsShim(input.launchedAs);
    if (shimPath === undefined) return undefined;
    return (yield* ownsLauncher(shimPath, input.versionsDir)) ? shimPath : undefined;
  }
  return yield* findPosixLauncher({ launchedAs: input.launchedAs, versionsDir: input.versionsDir });
});

/** Whether `launcher` is a link, unedited `t3` script, or unedited `t3.cmd` into this home's runtime/versions. */
const ownsLauncher = Effect.fn("cli.uninstall.owns_launcher")(function* (
  launcher: string,
  versionsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const realVersionsDir = yield* fs
    .realPath(versionsDir)
    .pipe(Effect.orElseSucceed(() => versionsDir));
  const scriptTarget =
    platform === "win32"
      ? yield* fs.readFileString(launcher).pipe(
          Effect.map(generatedWindowsShimTarget),
          Effect.orElseSucceed(() => undefined),
        )
      : yield* readPosixLauncherTarget(launcher);
  // The link or script text keeps a pruned (dangling) target; the real path sees through a
  // symlinked or junctioned T3 home.
  const targets = [
    ...(platform === "win32"
      ? []
      : [
          yield* fs.readLink(launcher).pipe(
            Effect.map((link) => path.resolve(path.dirname(launcher), link)),
            Effect.orElseSucceed(() => undefined),
          ),
          yield* fs.realPath(launcher).pipe(Effect.orElseSucceed(() => undefined)),
        ]),
    scriptTarget,
    scriptTarget !== undefined
      ? yield* fs.realPath(scriptTarget).pipe(Effect.orElseSucceed(() => undefined))
      : undefined,
  ];
  return targets.some(
    (target) =>
      target !== undefined &&
      (isVersionExecutable(path, versionsDir, target) ||
        isVersionExecutable(path, realVersionsDir, target)),
  );
});

/**
 * Launchers recorded in `runtime/launchers` by the install scripts and `t3 install` that still
 * point into this home's runtime/versions. npx can run a different version than the installed
 * one, so the launcher this process started from does not always name them.
 */
export const findRecordedLaunchers = Effect.fn("cli.uninstall.find_recorded_launchers")(function* (
  versionsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recorded = yield* fs
    .readFileString(path.join(path.dirname(versionsDir), "launchers"))
    .pipe(Effect.orElseSucceed(() => ""));
  const owned: Array<string> = [];
  for (const launcher of recorded.split(/\r?\n/).filter(Boolean)) {
    if (yield* ownsLauncher(launcher, versionsDir)) owned.push(launcher);
  }
  return owned;
});

/**
 * The `t3` launchers in the install bin dir and on PATH that point into this home's
 * runtime/versions. Installs from before launchers were recorded left them unrecorded.
 */
const findUnrecordedLaunchers = Effect.fn("cli.uninstall.find_unrecorded_launchers")(function* (
  versionsDir: string,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const candidates = [
    // Resolved as `t3 install` resolves it.
    path.resolve(environment["T3CODE_INSTALL_BIN_DIR"]?.trim() || path.join(home, ".local", "bin")),
    // A relative PATH entry names a different folder in every working directory.
    ...(environment["PATH"] ?? environment["Path"] ?? "")
      .split(platform === "win32" ? ";" : ":")
      .filter((directory) => path.isAbsolute(directory)),
  ]
    .map((directory) => path.join(directory, platform === "win32" ? "t3.cmd" : "t3"))
    // A version's own entry on PATH goes with the runtime directory.
    .filter((candidate) => !launcherOwnsVersionsDir(path, versionsDir, candidate));
  const owned: Array<string> = [];
  for (const launcher of new Set(candidates)) {
    if (yield* ownsLauncher(launcher, versionsDir)) owned.push(launcher);
  }
  return owned;
});

// cmd.exe needs verbatim quoting and literal paths, with delayed expansion disabled. The shell
// starts in System32 and runs ping from there, whatever directory `t3 uninstall` was run in.
// Detached, it has no console, so ping would open a window of its own without headless conhost.
export function spawnWindowsRemoval(environment: NodeJS.ProcessEnv, dir: string) {
  const ping = windowsSystem32Path(environment, "ping.exe");
  const conhost = windowsSystem32Path(environment, "conhost.exe");
  return NodeChildProcess.spawn(
    environment["ComSpec"] ?? environment["COMSPEC"] ?? windowsSystem32Path(environment, "cmd.exe"),
    [
      "/d",
      "/v:off",
      "/s",
      "/c",
      '"start "" /wait "%T3_UNINSTALL_CONHOST%" --headless "%T3_UNINSTALL_PING%" -n 3 127.0.0.1 >nul & rmdir /s /q "%T3_UNINSTALL_RUNTIME%""',
    ],
    {
      cwd: NodePath.win32.dirname(ping),
      env: {
        ...process.env,
        T3_UNINSTALL_CONHOST: conhost,
        T3_UNINSTALL_PING: ping,
        T3_UNINSTALL_RUNTIME: dir,
      },
      windowsVerbatimArguments: true,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
}

const planUninstall = Effect.fn("cli.uninstall.plan")(function* (input: {
  readonly baseDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const service = yield* BootService.BootService;
  const status = yield* service.status;
  const installedBaseDir =
    status.supported && status.installed ? status.installedBaseDir : undefined;
  const servesThisHome = installedBaseDir !== undefined && status.otherBaseDir === undefined;
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const runtimeDir = path.dirname(versionsDir);
  const wslRuntimeDir = path.join(input.baseDir, WSL_RUNTIME_CACHE_DIRECTORY);
  const exists = (directory: string) =>
    fs.exists(directory).pipe(Effect.orElseSucceed(() => false));
  const hasRuntimeDir = yield* exists(runtimeDir);
  const launchedAs = (yield* HostProcess.IsExecutable) ? yield* resolveLauncherPath : undefined;
  const launchedFrom = yield* findOwnedLauncher({ launchedAs, versionsDir });
  const plan: UninstallPlan = {
    service: servesThisHome,
    otherHomeService: servesThisHome ? undefined : installedBaseDir,
    unknownHomeService:
      status.supported && status.installed && installedBaseDir === undefined
        ? status.unitPath
        : undefined,
    versionsDir,
    launchers: [
      ...new Set([
        ...(launchedFrom === undefined ? [] : [launchedFrom]),
        ...(yield* findRecordedLaunchers(versionsDir)),
        ...(yield* findUnrecordedLaunchers(versionsDir)),
      ]),
    ],
    runtimeDir: hasRuntimeDir ? runtimeDir : undefined,
    wslRuntimeDir:
      (yield* HostProcess.Platform) === "linux" &&
      (servesThisHome || hasRuntimeDir) &&
      (yield* exists(wslRuntimeDir))
        ? wslRuntimeDir
        : undefined,
    userdataDir: path.join(input.baseDir, "userdata"),
  };
  return plan;
});

export const uninstallCommand = Command.make("uninstall", {
  ...projectLocationFlags,
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Remove everything without asking. Required from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Remove t3 from this machine: the background service, the launcher, and every downloaded version. Your projects and threads are kept.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, { prepareDirectories: false });
      return yield* runUninstall({ baseDir: config.baseDir, assumeYes: flags.yes }).pipe(
        Effect.provide(CliService.layer(config)),
      );
    }),
  ),
);

const logLeftService = (plan: UninstallPlan) =>
  plan.unknownHomeService !== undefined
    ? Console.log(
        `A T3 Code service definition was found, but its T3 home could not be determined, so it was not removed. Check ${plan.unknownHomeService}.`,
      )
    : plan.otherHomeService === undefined
      ? Effect.void
      : Console.log(
          `The T3 Code service serves ${plan.otherHomeService}, so it was not removed. Pass \`${BootService.formatBootServiceBaseDirOption(plan.otherHomeService)}\` to remove it.`,
        );

const runUninstall = Effect.fn("cli.uninstall.run")(function* (input: {
  readonly baseDir: string;
  readonly assumeYes: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const service = yield* BootService.BootService;
  const plan = yield* planUninstall({ baseDir: input.baseDir });

  if (!plan.service && plan.launchers.length === 0 && plan.runtimeDir === undefined) {
    yield* Console.log(`Nothing to remove: t3 is not installed for ${input.baseDir}.`);
    if (!(yield* HostProcess.IsExecutable)) {
      yield* Console.log(
        "  This t3 runs from a Node script, so it was installed by npm or built from source. Remove it the same way (`npm uninstall -g t3`, or delete the checkout).",
      );
    }
    yield* logLeftService(plan);
    return;
  }

  yield* Console.log("This will remove:");
  if (plan.service) yield* Console.log("  the background service (stopping it first)");
  for (const launcher of plan.launchers) yield* Console.log(`  the launcher at ${launcher}`);
  if (plan.runtimeDir !== undefined) {
    yield* Console.log(`  every downloaded version under ${plan.runtimeDir}`);
  }
  if (plan.wslRuntimeDir !== undefined) {
    yield* Console.log(
      `  the WSL runtimes under ${plan.wslRuntimeDir}, except one the desktop app runs or its t3 command uses`,
    );
  }
  yield* Console.log(
    `Your projects, threads, and settings under ${plan.userdataDir} are kept. Delete that directory yourself if you want them gone too.`,
  );

  if (!input.assumeYes) {
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      return yield* new CliUninstallError({
        reason:
          "Not a terminal, so nothing was removed. Rerun with --yes to confirm from a script.",
      });
    }
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({ message: "Remove t3 from this machine?", initial: false }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) {
      yield* Console.log("Left as is.");
      return;
    }
  }

  // The prompt can wait a long time; keep a service or launcher that changed hands meanwhile.
  if (plan.service && (yield* service.status).otherBaseDir !== undefined) {
    yield* Console.log("Left the background service: it now serves another T3 home.");
  } else if (plan.service) {
    yield* service.uninstall;
    yield* Console.log("Removed the background service.");
  }
  for (const launcher of plan.launchers) {
    if (!(yield* ownsLauncher(launcher, plan.versionsDir))) {
      yield* Console.log(`Left ${launcher}: it no longer runs this t3.`);
      continue;
    }
    yield* fs.remove(launcher, { force: true }).pipe(
      Effect.mapError(
        (cause) =>
          new CliUninstallError({
            reason: `Could not remove the launcher at ${launcher}.`,
            cause,
          }),
      ),
    );
    yield* Console.log(`Removed ${launcher}.`);
  }
  if (plan.runtimeDir !== undefined) {
    // Windows refuses to unlink this running executable; a detached shell removes it after exit.
    if (platform === "win32") {
      const runtimeDir = plan.runtimeDir;
      const notScheduled = () =>
        new CliUninstallError({
          reason: `Could not schedule removal of ${runtimeDir}. Delete it yourself once this window is closed.`,
        });
      yield* awaitDetachedSpawn(() => spawnWindowsRemoval(environment, runtimeDir)).pipe(
        Effect.mapError(notScheduled),
      );
      yield* Console.log(`${runtimeDir} will be removed once t3 exits.`);
    } else {
      yield* fs
        .remove(plan.runtimeDir, { recursive: true, force: true })
        .pipe(
          Effect.mapError(
            (cause) =>
              new CliUninstallError({ reason: `Could not remove ${plan.runtimeDir}.`, cause }),
          ),
        );
      yield* Console.log(`Removed ${plan.runtimeDir}.`);
    }
  }
  if (plan.wslRuntimeDir !== undefined) {
    const wslRuntimeDir = plan.wslRuntimeDir;
    const notRemoved = (cause?: unknown) =>
      new CliUninstallError({ reason: `Could not remove ${wslRuntimeDir}.`, cause });
    const result = yield* ProcessRunner.ProcessRunner.use((runner) =>
      runner.run({
        command: "sh",
        args: ["-s"],
        stdin: buildWslRuntimeRemoveScript(input.baseDir),
        outputMode: "truncate",
      }),
    ).pipe(Effect.provide(ProcessRunner.layer), Effect.mapError(notRemoved));
    if (result.code === WSL_RUNTIME_CACHE_IN_USE_EXIT_CODE) {
      yield* Console.log(
        `Left WSL runtimes under ${wslRuntimeDir}: the desktop app is using them.`,
      );
    } else if (result.code === WSL_RUNTIME_CACHE_LINKED_KEPT_EXIT_CODE) {
      yield* Console.log(
        `Removed the unused WSL runtimes under ${wslRuntimeDir}. Kept the one the desktop app's t3 command uses.`,
      );
    } else if (result.code !== 0) {
      return yield* notRemoved();
    } else {
      yield* Console.log(`Removed ${wslRuntimeDir}.`);
    }
  }
  yield* Console.log("");
  yield* Console.log("t3 is uninstalled. Thanks for trying T3 Code.");
  yield* logLeftService(plan);
});
