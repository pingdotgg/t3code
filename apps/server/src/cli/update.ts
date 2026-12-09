import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  displayVersion,
  forkBuildCommitOf,
  isForkBuildVersion,
  shortForkCommit,
} from "@t3tools/shared/forkBuild";
import {
  CLI_RELEASE_BASE_URL_ENV,
  CLI_RELEASE_CHANNELS,
  cliReleaseIndexPageUrl,
  cliReleaseChannelOf,
  newestCliReleaseVersion,
  releaseAssetUrl,
  updateFeedFileName,
  type CliReleaseChannel,
} from "@t3tools/shared/cliRelease";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag, Prompt } from "effect/cli";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import {
  ensurePinnedRuntimeInstalled,
  findPosixLaunchers,
  generatedWindowsShimTarget,
  launcherOwnsVersionsDir,
  isUnpublishedRelease,
  pinnedRuntimePaths,
  PinnedRuntimeInstallError,
  type PinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
  pinnedRuntimeVersionsDir,
  prunePinnedRuntimes,
  recordPinnedRuntimeLauncher,
  resolveLauncherPath,
  windowsShimTarget,
  writePosixLauncher,
} from "../cloud/pinnedRuntime.ts";
import {
  compareExactServiceVersions,
  decodeServiceUnit,
  isExactServiceVersion,
  SERVICE_LAUNCHER_PROTOCOL,
} from "../cloud/serviceProtocol.ts";
import { runStagedServicePreflight } from "../cloud/servicePreflight.ts";
import * as ForkRuntime from "../fork/ForkRuntime.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import type * as ServerConfig from "../config.ts";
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

const ReleaseIndex = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.optional(Schema.Boolean),
  }),
);
const decodeReleaseIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIndex));

const RELEASE_INDEX_TIMEOUT = Duration.seconds(30);
const RELEASE_INDEX_MAX_PAGES = 10;

const isPinnedRuntimeInstallError = Schema.is(PinnedRuntimeInstallError);

const resolveGithubToken = (
  explicitToken: string | undefined,
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined =>
  explicitToken?.trim() ||
  environment.GH_TOKEN?.trim() ||
  environment.GITHUB_TOKEN?.trim() ||
  undefined;

const buildAuthenticatedUpdateCommand = (input: {
  readonly requestedVersion?: string | undefined;
  readonly channel?: CliReleaseChannel | undefined;
  readonly allowDowngrade?: boolean;
  readonly assumeYes?: boolean;
}): string => {
  const parts = ["t3", "update"];
  if (input.requestedVersion !== undefined) {
    parts.push(input.requestedVersion);
  } else if (input.channel !== undefined) {
    parts.push("--channel", input.channel);
  }
  if (input.allowDowngrade) parts.push("--allow-downgrade");
  if (input.assumeYes) parts.push("--yes");
  parts.push("--github-token", "$(gh auth token)");
  return parts.join(" ");
};

export const resolveNewestVersion = Effect.fn("cli.update.resolve_newest")(function* (
  channel: CliReleaseChannel,
  explicitGithubToken?: string | undefined,
  retryCommand?: string | undefined,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const githubToken = resolveGithubToken(explicitGithubToken, environment);
  for (let page = 1; page <= RELEASE_INDEX_MAX_PAGES; page += 1) {
    const request = HttpClientRequest.get(cliReleaseIndexPageUrl(page)).pipe(
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
    );
    const authenticatedRequest =
      githubToken === undefined
        ? request
        : HttpClientRequest.setHeader(request, "Authorization", `Bearer ${githubToken}`);
    const body = yield* httpClient.execute(authenticatedRequest).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.mapError((error) => {
        const status =
          HttpClientError.isHttpClientError(error) && error.reason._tag === "StatusCodeError"
            ? error.reason.response.status
            : undefined;
        if (githubToken !== undefined && (status === 401 || status === 403)) {
          return new CliUpdateError({
            reason:
              "GitHub rejected the provided token while listing t3 releases. Check `--github-token` (or GH_TOKEN / GITHUB_TOKEN).",
            cause: error,
          });
        }
        return new CliUpdateError({ reason: "Could not list t3 releases.", cause: error });
      }),
      Effect.timeoutOrElse({
        duration: RELEASE_INDEX_TIMEOUT,
        orElse: () => Effect.fail(new CliUpdateError({ reason: "Timed out listing t3 releases." })),
      }),
    );
    const releases = yield* decodeReleaseIndex(body).pipe(
      Effect.mapError(
        () => new CliUpdateError({ reason: "The t3 release index had an unexpected shape." }),
      ),
    );
    const version = newestCliReleaseVersion(releases, channel, {
      includeDrafts: channel === "preview" && githubToken !== undefined,
    });
    if (version !== undefined) return version;
    if (releases.length === 0) break;
  }
  if (channel === "preview") {
    const command = retryCommand ?? buildAuthenticatedUpdateCommand({ channel: "preview" });
    return yield* new CliUpdateError({
      reason:
        githubToken === undefined
          ? `No published preview release was found. If it's behind auth, run \`${command}\`.`
          : "No preview release was found. Make sure your GitHub token has access to pingdotgg/t3code.",
    });
  }
  return yield* new CliUpdateError({ reason: `No published ${channel} release was found.` });
});

/** The version an update mirror's feed file for this platform offers on `channel`. */
export const resolveMirrorVersion = Effect.fn("cli.update.resolve_mirror")(function* (
  mirror: { readonly organization: string; readonly feedUrl: string },
  channel: CliReleaseChannel,
) {
  if (channel === "preview") {
    return yield* new CliUpdateError({
      reason: `${mirror.organization}'s update mirror has no preview builds.`,
    });
  }
  const httpClient = yield* HttpClient.HttpClient;
  const fileName = updateFeedFileName(
    channel === "nightly" ? "nightly" : "latest",
    yield* HostProcess.Platform,
    yield* HostProcess.Architecture,
  );
  const url = releaseAssetUrl(mirror.feedUrl, fileName);
  // Not the URL, whose query can hold the mirror's access token.
  const unreadable = new CliUpdateError({
    reason: `Could not read ${fileName} from ${mirror.organization}'s update mirror.`,
  });
  const body = yield* httpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.mapError(() => unreadable),
    Effect.timeoutOrElse({
      duration: RELEASE_INDEX_TIMEOUT,
      orElse: () => Effect.fail(unreadable),
    }),
  );
  const version = /^version:\s*["']?([^"'\s]+)/m.exec(body)?.[1];
  if (
    version === undefined ||
    !isExactServiceVersion(version) ||
    cliReleaseChannelOf(version) !== channel
  ) {
    return yield* unreadable;
  }
  return version;
});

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
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  if (input.launchedAs === undefined) return Option.none<string>();
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const ownsTarget = (candidate: string) => launcherOwnsVersionsDir(path, versionsDir, candidate);
  const remember = (launcher: string) =>
    recordPinnedRuntimeLauncher({ baseDir: input.baseDir, launcher }).pipe(
      Effect.mapError(
        () => new CliUpdateError({ reason: `Could not record the t3 launcher at ${launcher}.` }),
      ),
    );

  if (platform === "win32") {
    const repointed: Array<string> = [];
    for (const shimPath of yield* findWindowsShims(input.launchedAs, versionsDir)) {
      const current = yield* fs.readFileString(shimPath).pipe(Effect.option);
      // Only a shim exactly as written; an edited one is the user's own wrapper.
      const quoted = Option.isSome(current) ? generatedWindowsShimTarget(current.value) : undefined;
      if (quoted === undefined || !ownsTarget(quoted)) continue;
      yield* remember(shimPath);
      yield* fs
        .writeFileString(shimPath, `@echo off\r\n"${input.targetEntryPath}" %*`)
        .pipe(
          Effect.mapError(
            () =>
              new CliUpdateError({ reason: `Could not rewrite the t3 launcher at ${shimPath}.` }),
          ),
        );
      repointed.push(shimPath);
    }
    return Option.fromNullishOr(repointed[0]);
  }

  // argv0 names the runtime, not the script that ran it, so repoint every one that runs it.
  const launchers = yield* findPosixLaunchers({ launchedAs: input.launchedAs, versionsDir });
  for (const launcher of launchers) {
    yield* remember(launcher);
    yield* writePosixLauncher({
      launcher,
      executable: input.targetEntryPath,
      exclusive: false,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new CliUpdateError({
            reason: `Could not repoint the t3 launcher at ${launcher}.`,
            cause,
          }),
      ),
    );
  }
  return Option.fromNullishOr(launchers[0]);
});

/** Windows executables see their own path, so locate the installer shims by matching their target. */
const findWindowsShims = Effect.fn("cli.update.find_windows_shims")(function* (
  executablePath: string,
  versionsDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const candidates = [
    ...(environment["T3CODE_INSTALL_BIN_DIR"] ? [environment["T3CODE_INSTALL_BIN_DIR"]] : []),
    ...(environment["PATH"] ?? environment["Path"] ?? "").split(";"),
  ]
    .filter((entry) => entry.trim().length > 0)
    .map((directory) => ({
      shimPath: path.join(directory, "t3.cmd"),
      parseTarget: windowsShimTarget,
    }));
  if (versionsDir !== undefined) {
    const recorded = yield* fs
      .readFileString(path.join(path.dirname(versionsDir), "launchers"))
      .pipe(Effect.orElseSucceed(() => ""));
    for (const shimPath of recorded.split(/\r?\n/)) {
      if (path.isAbsolute(shimPath) && path.basename(shimPath).toLowerCase() === "t3.cmd") {
        candidates.push({ shimPath, parseTarget: generatedWindowsShimTarget });
      }
    }
  }
  const shims: Array<string> = [];
  const seen = new Set<string>();
  for (const { shimPath, parseTarget } of candidates) {
    const key = path.resolve(shimPath).toLowerCase();
    if (seen.has(key)) continue;
    const contents = yield* fs.readFileString(shimPath).pipe(Effect.option);
    if (Option.isNone(contents)) continue;
    const target = parseTarget(contents.value);
    if (
      target !== undefined &&
      path.resolve(target).toLowerCase() === path.resolve(executablePath).toLowerCase()
    ) {
      seen.add(key);
      shims.push(shimPath);
    }
  }
  return shims;
});

/** The first of {@link findWindowsShims}: the shim a user most likely ran. */
export const findWindowsShim = (executablePath: string, versionsDir?: string) =>
  findWindowsShims(executablePath, versionsDir).pipe(Effect.map((shims) => shims[0]));

const updateFlags = {
  ...projectLocationFlags,
  channel: Flag.Literals("channel", CLI_RELEASE_CHANNELS).pipe(
    Flag.withDescription(
      "Release channel to follow. Defaults to the channel this t3 was published on.",
    ),
    Flag.optional,
  ),
  allowDowngrade: Flag.Boolean("allow-downgrade").pipe(
    Flag.withDescription("Allow moving to an older version than the one running."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Restart the background service without asking. Required to restart it from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
  githubToken: Flag.String("github-token").pipe(
    Flag.withDescription(
      "GitHub token for listing and downloading unlisted preview releases. Defaults to GH_TOKEN or GITHUB_TOKEN.",
    ),
    Flag.optional,
  ),
};

const versionArgument = Argument.String("version").pipe(
  Argument.withDescription(
    "Exact version to install. Defaults to the newest release on the channel.",
  ),
  Argument.optional,
);

export const updateCommand = Command.make("update", {
  ...updateFlags,
  version: versionArgument,
}).pipe(
  Command.withDescription(
    "Download a newer t3 and switch this machine to it, including the background service when one is installed.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      const fork = yield* ForkRuntime.readForkSource(config.baseDir).pipe(
        Effect.mapError((error) => new CliUpdateError({ reason: error.reason, cause: error })),
      );
      if (Option.isSome(fork)) {
        if (Option.isSome(flags.version) || Option.isSome(flags.channel)) {
          return yield* new CliUpdateError({
            reason: `This T3 home follows the fork ${ForkRuntime.forkSourceLabel(fork.value)}, so \`t3 update\` takes no version or channel: it moves to the fork's newest commit. To follow T3 Code releases again, run \`t3 fork --reset\`.`,
          });
        }
        return yield* runForkUpdate({
          baseDir: config.baseDir,
          logsDir: config.logsDir,
          databasePath: config.dbPath,
          serverRuntimeStatePath: config.serverRuntimeStatePath,
          source: fork.value,
          saveSource: false,
          allowDowngrade: flags.allowDowngrade,
          assumeYes: flags.yes,
        }).pipe(Effect.provide(forkUpdateLayer(config)));
      }
      return yield* runUpdate({
        baseDir: config.baseDir,
        logsDir: config.logsDir,
        databasePath: config.dbPath,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
        channel: Option.getOrUndefined(flags.channel),
        requestedVersion: Option.getOrUndefined(flags.version),
        allowDowngrade: flags.allowDowngrade,
        assumeYes: flags.yes,
        githubToken: Option.getOrUndefined(flags.githubToken),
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

/** What {@link runForkUpdate} needs beyond the command's own services. */
export const forkUpdateLayer = (config: ServerConfig.ServerConfig["Service"]) =>
  Layer.mergeAll(
    CliService.layer(config),
    ManagedPolicy.layer,
    ForkRuntime.layer({ baseDir: config.baseDir, logsDir: config.logsDir }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(ProcessRunner.layer, FetchHttpClient.layer)));

const FORK_BUILD_STAGE_LABELS: Record<ForkRuntime.ForkBuildStage, string> = {
  fetch: "Fetching the fork...",
  install: "Installing the fork's dependencies...",
  build: "Building T3 Code. This takes a few minutes...",
  validate: "Checking the new executable...",
  cached: "Using the build already on this machine...",
};

/** The newest commit of a fork, as `t3 update` and `t3 fork` report checking for it. */
export const resolveForkHead = Effect.fn("cli.update.resolve_fork_head")(function* (
  source: ForkRuntime.ForkSource,
) {
  const forkRuntime = yield* ForkRuntime.ForkRuntime;
  const progress = createUpdateProgress();
  progress.status(`Checking ${ForkRuntime.forkSourceLabel(source)}...`);
  return yield* forkRuntime.resolveHead(source).pipe(
    Effect.ensuring(Effect.sync(progress.finish)),
    Effect.mapError((error) => new CliUpdateError({ reason: error.reason, cause: error })),
  );
});

/**
 * Moves this machine to `commit` of `source` (its newest commit by default): builds it here, then
 * switches as a release update does.
 */
export const runForkUpdate = Effect.fn("cli.update.run_fork")(function* (input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly databasePath: string;
  readonly serverRuntimeStatePath: string;
  readonly source: ForkRuntime.ForkSource;
  /** `t3 fork <repository>` saves the source once a build of it is ready, right before the switch. */
  readonly saveSource: boolean;
  readonly allowDowngrade: boolean;
  readonly assumeYes: boolean;
  readonly commit?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const runner = yield* ProcessRunner.ProcessRunner;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const service = yield* BootService.BootService;
  const forkRuntime = yield* ForkRuntime.ForkRuntime;
  const failed = (error: { readonly reason: string }) =>
    new CliUpdateError({ reason: error.reason, cause: error });
  if (policy.document?.limits?.updates !== undefined) {
    return yield* new CliUpdateError({
      reason: `${policy.document.organization} manages updates on this machine, so it cannot follow a fork.`,
    });
  }

  const label = ForkRuntime.forkSourceLabel(input.source);
  const commit = input.commit ?? (yield* resolveForkHead(input.source));
  const progress = createUpdateProgress();

  const currentVersion = packageJson.version;
  const currentCommit = forkBuildCommitOf(currentVersion);
  const validate = (candidate: ForkRuntime.ForkBuild) =>
    runStagedServicePreflight({
      runner,
      runtime: candidate.paths,
      targetVersion: candidate.version,
      databasePath: input.databasePath,
      // The build then runs under its own launcher.
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
    });
  const current = {
    version: currentVersion,
    paths: pinnedRuntimePaths(path, input.baseDir, currentVersion, platform),
  };
  // This t3 can come from another T3 home, whose runtime store this home does not share.
  const currentIsHere =
    currentCommit === commit &&
    (yield* fs.exists(current.paths.entryPath).pipe(Effect.orElseSucceed(() => false)));
  // What a build must be newer than: the newest fork build this home already runs.
  const status = yield* service.status.pipe(Effect.option);
  const serviceVersion = Option.flatMapNullishOr(status, (value) =>
    value.installed && value.otherBaseDir === undefined ? value.installedVersion : undefined,
  );
  const installedFork = [currentVersion, ...Option.toArray(serviceVersion)]
    .filter(isForkBuildVersion)
    .toSorted(compareExactServiceVersions)
    .at(-1);
  // Leaving releases for a fork is a change of source, not of version order.
  const allowDowngrade = input.allowDowngrade || installedFork === undefined;
  const build = yield* (
    currentIsHere
      ? // A service on a later commit may have migrated the database past this build.
        validate(current).pipe(
          Effect.as(current),
          Effect.mapError((error) =>
            failed({
              reason:
                error._tag === "PinnedRuntimePreflightBlockedError"
                  ? error.reason
                  : `This build of ${label} could not confirm it supports this database, so t3 did not switch to it.`,
            }),
          ),
        )
      : forkRuntime
          .prepare({
            source: input.source,
            commit,
            newerThan: allowDowngrade ? undefined : installedFork,
            onStage: (stage) => progress.status(FORK_BUILD_STAGE_LABELS[stage]),
            validate,
          })
          .pipe(
            Effect.mapError((error) =>
              failed(error._tag === "ForkError" ? error : { reason: error.reason }),
            ),
          )
  ).pipe(Effect.ensuring(Effect.sync(progress.finish)));

  yield* switchRuntime({
    baseDir: input.baseDir,
    logsDir: input.logsDir,
    serverRuntimeStatePath: input.serverRuntimeStatePath,
    allowDowngrade,
    assumeYes: input.assumeYes,
    progress,
    targetVersion: build.version,
    targetLabel: `${label} ${shortForkCommit(commit)}`,
    install: Effect.succeed(build.paths),
    beforeSwitch: input.saveSource
      ? ForkRuntime.writeForkSource(input.baseDir, input.source).pipe(Effect.mapError(failed))
      : // Another `t3 fork` may have changed the source while this build ran.
        ForkRuntime.readForkSource(input.baseDir).pipe(
          Effect.mapError(failed),
          Effect.filterOrFail(
            (saved) =>
              Option.isSome(saved) &&
              saved.value.repository === input.source.repository &&
              saved.value.branch === input.source.branch,
            () =>
              new CliUpdateError({
                reason: `This T3 home stopped following ${label} while its build ran, so t3 did not switch to it.`,
              }),
          ),
          Effect.asVoid,
        ),
  });
});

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
  const platform = yield* HostProcess.Platform;
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  if (platform === "linux") {
    const cgroup = yield* fs.readFileString(`/proc/${pid}/cgroup`).pipe(Effect.option);
    return Option.isSome(cgroup) && cgroup.value.includes("/t3code.service");
  }
  if (platform === "darwin") {
    const parent = yield* runner
      .run({
        command: "ps",
        args: ["-o", "ppid=", "-p", String(pid)],
        timeout: Duration.seconds(5),
      })
      .pipe(Effect.option);
    const ppid = Option.isSome(parent) && parent.value.code === 0 ? parent.value.stdout.trim() : "";
    if (!/^\d+$/.test(ppid)) return false;
    const command = yield* runner
      .run({ command: "ps", args: ["-o", "command=", "-p", ppid], timeout: Duration.seconds(5) })
      .pipe(
        Effect.map((result) => (result.code === 0 ? result.stdout : "")),
        Effect.orElseSucceed(() => ""),
      );
    return /__service-launcher/.test(command);
  }
  return false;
});

export const runUpdate = Effect.fn("cli.update.run")(function* (input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly databasePath: string;
  readonly serverRuntimeStatePath: string;
  readonly channel: CliReleaseChannel | undefined;
  readonly requestedVersion: string | undefined;
  readonly allowDowngrade: boolean;
  readonly assumeYes: boolean;
  readonly githubToken?: string | undefined;
  /** See {@link switchRuntime}. `t3 fork --reset` stops following the fork here. */
  readonly beforeSwitch?:
    | Effect.Effect<void, CliUpdateError, FileSystem.FileSystem | Path.Path>
    | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const httpClient = yield* HttpClient.HttpClient;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const mirror = managedUpdateMirror(policy.document);
  const githubToken = resolveGithubToken(input.githubToken, environment);

  const currentVersion = packageJson.version;
  const channel = input.channel ?? cliReleaseChannelOf(currentVersion);
  const refusal = managedUpdateRefusal(
    policy.document,
    input.requestedVersion === undefined ? channel : cliReleaseChannelOf(input.requestedVersion),
  );
  if (refusal !== undefined) {
    return yield* new CliUpdateError({ reason: refusal });
  }
  if (
    input.requestedVersion !== undefined &&
    // A fork's build is no release, even while one is still in the runtime store.
    (!isExactServiceVersion(input.requestedVersion) || isForkBuildVersion(input.requestedVersion))
  ) {
    return yield* new CliUpdateError({
      reason: `'${input.requestedVersion}' is not an exact t3 version.`,
    });
  }
  const retryCommand = buildAuthenticatedUpdateCommand({
    requestedVersion: input.requestedVersion,
    channel: input.channel,
    allowDowngrade: input.allowDowngrade,
    assumeYes: input.assumeYes,
  });
  const progress = createUpdateProgress();
  progress.status("Checking for updates...");
  const targetVersion = yield* (
    input.requestedVersion !== undefined
      ? Effect.succeed(input.requestedVersion)
      : mirror === undefined
        ? resolveNewestVersion(channel, githubToken, retryCommand)
        : resolveMirrorVersion(mirror, channel)
  ).pipe(Effect.ensuring(Effect.sync(progress.finish)));
  const targetChannel = cliReleaseChannelOf(targetVersion);

  const currentChannel = cliReleaseChannelOf(currentVersion);
  if (targetChannel === "preview" && currentChannel !== "preview") {
    yield* Console.log(
      [
        `t3@${targetVersion} is a preview build.`,
        "  Preview builds are cut by maintainers from unreleased branches to exercise the release",
        "  pipeline. They can be broken, receive no fixes, and are never offered as updates; you",
        `  will have to switch back to ${currentChannel} yourself with \`t3 update --channel ${currentChannel} --allow-downgrade\`.`,
      ].join("\n"),
    );
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      return yield* new CliUpdateError({
        reason:
          "Refusing to install a preview build without confirmation. Run this from a terminal to confirm, or pass --channel preview from an interactive shell.",
      });
    }
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({ message: "Install the preview build anyway?", initial: false }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) {
      yield* Console.log("Left as is.");
      return;
    }
  }

  const releaseBaseUrl =
    mirror?.feedUrl ?? (environment[CLI_RELEASE_BASE_URL_ENV]?.trim() || undefined);
  const install = ensurePinnedRuntimeInstalled({
    onProgress: progress.report,
    baseDir: input.baseDir,
    version: targetVersion,
    fs,
    path,
    runner,
    httpClient,
    platform,
    arch,
    releaseBaseUrl,
    githubToken: releaseBaseUrl === undefined ? githubToken : undefined,
    requirePublishedRelease: mirror !== undefined,
    validate: (runtime) =>
      runStagedServicePreflight({
        runner,
        runtime,
        targetVersion,
        databasePath: input.databasePath,
        // The target then runs under its own launcher, so only its database check matters. Older
        // builds may predate protocol 4; every stable release since 0.0.43 accepts 3.
        launcherProtocol:
          compareExactServiceVersions(targetVersion, currentVersion) < 0
            ? 3
            : SERVICE_LAUNCHER_PROTOCOL,
      }).pipe(
        Effect.catchTags({
          PinnedRuntimeInstallError: (error) =>
            Effect.fail(
              error.exitCode === undefined
                ? error
                : new PinnedRuntimePreflightBlockedError({
                    version: targetVersion,
                    reason: `t3@${targetVersion} could not confirm it supports this database (its check exited with code ${error.exitCode}), so t3 did not switch to it.`,
                  }),
            ),
        }),
      ),
  }).pipe(
    Effect.ensuring(Effect.sync(progress.finish)),
    Effect.catchTags({
      PinnedRuntimePreflightBlockedError: (error) =>
        Effect.fail(new CliUpdateError({ reason: error.reason })),
    }),
    Effect.catchIf(
      (error): error is PinnedRuntimeInstallError =>
        isPinnedRuntimeInstallError(error) &&
        releaseBaseUrl === undefined &&
        githubToken !== undefined &&
        error.downloadHost === "api.github.com" &&
        (error.httpStatus === 401 || error.httpStatus === 403),
      (error) =>
        Effect.fail(
          new CliUpdateError({
            reason:
              "GitHub rejected the provided token while downloading t3. Check `--github-token` (or GH_TOKEN / GITHUB_TOKEN).",
            cause: error,
          }),
        ),
    ),
    Effect.catchIf(isUnpublishedRelease, () => {
      if (mirror !== undefined) {
        return Effect.fail(
          new CliUpdateError({
            reason: `${mirror.organization}'s update mirror has no t3@${targetVersion} for this machine.`,
          }),
        );
      }
      if (githubToken === undefined) {
        return Effect.fail(
          new CliUpdateError({
            reason: `No release archive was found for t3@${targetVersion}. If it's behind auth, run \`${retryCommand}\`.`,
          }),
        );
      }
      return Effect.fail(
        new CliUpdateError({
          reason: `No release archive was found for t3@${targetVersion}. Make sure the release exists and your GitHub token has access to pingdotgg/t3code.`,
        }),
      );
    }),
  );

  return yield* switchRuntime({
    baseDir: input.baseDir,
    logsDir: input.logsDir,
    serverRuntimeStatePath: input.serverRuntimeStatePath,
    allowDowngrade: input.allowDowngrade,
    assumeYes: input.assumeYes,
    progress,
    targetVersion,
    targetLabel: `${targetVersion} (${targetChannel})`,
    install,
    beforeSwitch: input.beforeSwitch,
  });
});

/**
 * Points this machine's `t3` and its background service at `targetVersion`. `install` puts that
 * runtime in this home's store and checks it; releases download it, a fork has built it.
 */
const switchRuntime = Effect.fn("cli.update.switch_runtime")(function* (input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly serverRuntimeStatePath: string;
  readonly allowDowngrade: boolean;
  readonly assumeYes: boolean;
  readonly progress: ReturnType<typeof createUpdateProgress>;
  readonly targetVersion: string;
  /** How messages name the target, such as `1.2.3 (nightly)`. */
  readonly targetLabel: string;
  readonly install: Effect.Effect<PinnedRuntimePaths, CliUpdateError>;
  /**
   * Runs once the target is ready and checked, right before the first change to this machine.
   * A change of source records itself here: every failure before leaves the old source, and
   * every failure after leaves the new one, which running the command again completes.
   */
  readonly beforeSwitch?:
    | Effect.Effect<void, CliUpdateError, FileSystem.FileSystem | Path.Path>
    | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const service = yield* BootService.BootService;
  const { progress, targetVersion, targetLabel } = input;
  const currentVersion = packageJson.version;
  const target = displayVersion(targetVersion);
  const targetChannel = cliReleaseChannelOf(targetVersion);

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
  // A release and a fork build have no order between them: moving from one to the other is a
  // change of source, so only what is installed of the target's kind can make it a downgrade.
  const newestInstalled = [
    currentVersion,
    ...(serviceVersion === undefined ? [] : [serviceVersion]),
  ]
    .filter((version) => isForkBuildVersion(version) === isForkBuildVersion(targetVersion))
    .toSorted(compareExactServiceVersions)
    .at(-1);

  if (executableCurrent && serviceCurrent) {
    // Nothing to switch, but a change of source still needs the target checked first.
    if (input.beforeSwitch !== undefined) {
      yield* input.install;
      yield* input.beforeSwitch;
    }
    yield* Console.log(
      serviceVersion !== undefined
        ? `t3 and its background service are already on ${targetLabel}.`
        : `t3 is already on ${targetLabel}.`,
    );
    return;
  }
  if (
    !input.allowDowngrade &&
    newestInstalled !== undefined &&
    compareExactServiceVersions(targetVersion, newestInstalled) < 0
  ) {
    return yield* new CliUpdateError({
      reason: `t3@${target} is older than the installed ${displayVersion(newestInstalled)}. Pass --allow-downgrade to install it anyway.`,
    });
  }

  const alreadyOnDisk = yield* fs
    .readFileString(pinnedRuntimePaths(path, input.baseDir, targetVersion, platform).sentinelPath)
    .pipe(
      Effect.map((sentinel) => sentinel.trim() === targetVersion),
      Effect.orElseSucceed(() => false),
    );

  progress.heading(
    executableCurrent && restartPending
      ? `The background service is still running the version before ${targetLabel}.`
      : executableCurrent
        ? `Updating the background service ${serviceVersion === undefined ? "(unknown version)" : displayVersion(serviceVersion)} -> ${targetLabel}.`
        : alreadyOnDisk
          ? "Switching T3 Code"
          : "Updating T3 Code",
    executableCurrent
      ? ""
      : `${displayVersion(currentVersion)} → ${target}${targetChannel === "stable" ? "" : ` (${targetChannel})`}`,
  );
  let restartService = false;
  if (serviceInstalled && !serviceCurrent) {
    yield* Console.log(
      "  A background service is installed for this T3 home. Restarting it interrupts anything running in it: agent turns, terminals, remote clients.",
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
        "  Not a terminal, so the service keeps running its current version. Rerun with --yes to restart it now, or run `t3 service restart` later.",
      );
    }
  }

  const runtime = yield* input.install;
  if (input.beforeSwitch !== undefined) yield* input.beforeSwitch;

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
      Effect.flatMap((target) =>
        target.install({ allowDowngrade: input.allowDowngrade, start: restartService }),
      ),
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
            reason: `t3@${target} is installed but the background service could not be ${restartService ? "updated" : "pointed at it"}: ${error.message}`,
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

  progress.success(`Installed T3 Code ${target}`);
  if (Option.isSome(repointed)) {
    yield* Console.log("  Run t3 to get started.\n");
  } else {
    // Command Prompt and PowerShell share no quoted form, so Windows keeps the bare path.
    const entry =
      platform === "win32" ? runtime.entryPath : hostShellWord(platform, runtime.entryPath);
    yield* Console.log(`  Run ${entry}\n`);
  }
  if (servicePlan?.handedOff === true) {
    yield* Console.log(
      `  Background service switching to ${target} outside this session, since this session runs inside it and disconnects when it restarts. Result: ${servicePlan.logPath}`,
    );
  } else if (servicePlan !== undefined && restartService) {
    yield* Console.log(`  Background service restarted on ${target}`);
  } else if (serviceInstalled && serviceCurrent) {
    yield* Console.log(`  Background service already on ${target}`);
  } else if (serviceInstalled) {
    // A pending restart means the service already points at serviceVersion but runs an older one.
    const running =
      serviceVersion === undefined
        ? "an unknown version"
        : restartPending
          ? `the version before ${serviceVersion}`
          : serviceVersion;
    yield* Console.log(
      `  Background service still running ${running}. Run \`t3 service restart\` when you are ready to switch it to ${target}.`,
    );
  } else if (status.installed && status.installedBaseDir === undefined) {
    yield* Console.log(
      `  A background service definition was found, but its T3 home could not be determined, so it was left unchanged. Check ${status.unitPath}.`,
    );
  } else if (status.installed && !servesThisHome) {
    yield* Console.log(
      `  The background service serves ${status.installedBaseDir} and was left unchanged.`,
    );
  }
  if (foreground !== undefined) {
    yield* Console.log(
      `  A server started by hand is still running at ${foreground.origin} (pid ${foreground.pid}). Stop it and start it again to pick up ${target}.`,
    );
  }
});
