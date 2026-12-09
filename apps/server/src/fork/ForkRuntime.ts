// @effect-diagnostics nodeBuiltinImport:off -- The source key is a plain digest with no Effect service.
import * as NodeCrypto from "node:crypto";

import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import {
  forkBuildCommitOf,
  forkBuildTimeOf,
  forkBuildVersion,
  isForkBuildVersion,
  isForkCommit,
} from "@t3tools/shared/forkBuild";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";

import {
  ensurePinnedRuntimeInstalled,
  type PinnedRuntimeInstallError,
  type PinnedRuntimePaths,
  pinnedRuntimePaths,
  type PinnedRuntimePreflightBlockedError,
  pinnedRuntimeVersionsDir,
} from "../cloud/pinnedRuntime.ts";
import { compareExactServiceVersions } from "../cloud/serviceProtocol.ts";
import { acquireServiceSelectionLock } from "../cloud/serviceSelectionLock.ts";
import * as ProcessRunner from "../processRunner.ts";

const FORK_SOURCE_FILE = "fork.json";
const FORK_BRANCH = "main";
const BUILD_SCRIPT = "scripts/build-local-cli.ts";
const BUILD_LOG_FILE = "fork-build.log";
const GIT_TIMEOUT = Duration.minutes(10);
const BUILD_TIMEOUT = Duration.minutes(60);
const BUILD_TOOLS = ["git", "vp", "cargo"] as const;

/** The repository and branch a T3 home builds itself from, saved in `<home>/fork.json`. */
export const ForkSource = Schema.Struct({
  repository: Schema.String.check(Schema.isNonEmpty()),
  branch: Schema.String.check(Schema.isNonEmpty()),
});
export type ForkSource = typeof ForkSource.Type;
const ForkSourceJson = fromJsonStringPretty(ForkSource);
const decodeForkSource = Schema.decodeUnknownEffect(ForkSourceJson);
const encodeForkSource = Schema.encodeEffect(ForkSourceJson);
const decodeManifestVersion = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);

export class ForkError extends Schema.TaggedError<ForkError>()("ForkError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

/**
 * The source for what a person typed, such as `github.com/you/t3code`. A URL with a login is
 * refused: the file is plain text, and git has a credential helper and an SSH agent for that.
 */
export function parseForkRepository(
  input: string,
): { readonly source: ForkSource } | { readonly reason: string } {
  const typed = input.trim();
  if (typed === "" || typed.startsWith("-")) {
    return { reason: "Give a Git repository, such as github.com/you/t3code." };
  }
  const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed);
  const isScp = /^[^/\s@]+@[^:/\s]+:.+/.test(typed);
  const isPath = typed.startsWith("/") || /^[a-z]:[\\/]/i.test(typed);
  const isHostPath = /^[^/\s:@]+\.[^/\s:@]+\/\S+$/.test(typed);
  if (!isUrl && !isScp && !isPath && !isHostPath) {
    return { reason: `'${typed}' is not a Git repository. Try github.com/you/t3code.` };
  }
  const repository = isHostPath && !isUrl ? `https://${typed}` : typed;
  if (withoutRemoteUrlCredentials(repository) !== repository) {
    return {
      reason:
        "Remove the login from the repository URL. t3 reads the repository with your Git credential helper or SSH agent.",
    };
  }
  return { source: { repository, branch: FORK_BRANCH } };
}

/**
 * The same for every spelling of one repository and branch, so clients can group hosts by fork.
 * The port stays in it: two servers on one host are two repositories.
 */
export const forkSourceKey = (source: ForkSource): string => {
  const port = /^[a-z][a-z0-9+.-]*:\/\/[^/]*:(\d+)(?:\/|$)/i.exec(source.repository)?.[1] ?? "";
  return NodeCrypto.createHash("sha256")
    .update(`${normalizeGitRemoteUrl(source.repository)}\n${port}\n${source.branch}`)
    .digest("hex")
    .slice(0, 16);
};

/** `owner/repo`: the last two parts of the repository's path, with no host or login. */
export const forkSourceLabel = (source: ForkSource): string =>
  normalizeGitRemoteUrl(source.repository)
    .split(/[\\/]/)
    .filter((part) => part !== "")
    .slice(-2)
    .join("/");

const forkSourcePath = (path: Path.Path, baseDir: string) => path.join(baseDir, FORK_SOURCE_FILE);

/**
 * None for a home that follows releases. A file that cannot be read fails instead: reading it as
 * "no fork" would let a release update replace the fork.
 */
export const readForkSource = Effect.fn("ForkRuntime.readSource")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = forkSourcePath(path, baseDir);
  const unreadable = (cause: unknown) =>
    new ForkError({
      reason: `${file} could not be read. Fix it, or remove it to follow T3 Code releases.`,
      cause,
    });
  const text = yield* fs.readFileString(file).pipe(
    Effect.asSome,
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(Option.none<string>())
        : Effect.fail(unreadable(error)),
    ),
  );
  if (Option.isNone(text)) return Option.none<ForkSource>();
  return Option.some(yield* decodeForkSource(text.value).pipe(Effect.mapError(unreadable)));
});

/**
 * Why a build of `version` must not serve `baseDir`: a release on a home that `t3 fork` builds
 * from a repository, or a fork build on a home that follows releases. Undefined when they match.
 * Only `t3 fork` moves a home between the two.
 */
export const homeSourceMismatch = Effect.fn("ForkRuntime.homeSourceMismatch")(function* (
  baseDir: string,
  version: string,
) {
  const followsFork = Option.isSome(yield* readForkSource(baseDir));
  if (followsFork === isForkBuildVersion(version)) return undefined;
  return followsFork
    ? `${baseDir} is built from a fork, and this t3 is a release. Run \`t3 update\` with the fork's t3 to rebuild it, or \`t3 fork --reset\` to go back to releases.`
    : `This t3 was built from a fork that ${baseDir} does not follow. Install a release, or run \`t3 fork <repository>\` again.`;
});

export const writeForkSource = Effect.fn("ForkRuntime.writeSource")(function* (
  baseDir: string,
  source: ForkSource,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = forkSourcePath(path, baseDir);
  // Renamed into place, so a reader never sees half a file and takes it for a broken one.
  const staged = `${file}.${process.pid}.tmp`;
  yield* encodeForkSource(source).pipe(
    Effect.tap(() => fs.makeDirectory(baseDir, { recursive: true })),
    Effect.flatMap((text) => fs.writeFileString(staged, `${text}\n`)),
    Effect.andThen(fs.rename(staged, file)),
    Effect.mapError((cause) => new ForkError({ reason: `Could not write ${file}.`, cause })),
  );
});

export const removeForkSource = Effect.fn("ForkRuntime.removeSource")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = forkSourcePath(path, baseDir);
  yield* fs
    .remove(file, { force: true })
    .pipe(
      Effect.mapError((cause) => new ForkError({ reason: `Could not remove ${file}.`, cause })),
    );
});

export type ForkBuildStage = "fetch" | "install" | "build" | "validate" | "cached";

export interface ForkBuild {
  readonly version: string;
  readonly paths: PinnedRuntimePaths;
}

export class ForkRuntime extends Context.Service<
  ForkRuntime,
  {
    /** The newest commit of the source's branch, read from the remote without a checkout. */
    readonly resolveHead: (source: ForkSource) => Effect.Effect<string, ForkError>;
    /**
     * A runtime built from exactly `commit`, published in this home's runtime store. Builds are
     * reused, and serialized per home across the CLI and the server.
     */
    readonly prepare: (input: {
      readonly source: ForkSource;
      readonly commit: string;
      /** Reuse only this version or a newer build: the service launcher only moves forward. */
      readonly newerThan?: string | undefined;
      readonly validate: (
        build: ForkBuild,
      ) => Effect.Effect<void, PinnedRuntimeInstallError | PinnedRuntimePreflightBlockedError>;
      readonly onStage?: ((stage: ForkBuildStage) => void) | undefined;
    }) => Effect.Effect<ForkBuild, ForkError | PinnedRuntimePreflightBlockedError>;
  }
>()("t3/fork/ForkRuntime") {}

const make = Effect.fn("ForkRuntime.make")(function* (config: {
  readonly baseDir: string;
  readonly logsDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const httpClient = yield* HttpClient.HttpClient;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const workDir = path.join(config.baseDir, "fork");
  const logPath = path.join(config.logsDir, BUILD_LOG_FILE);
  const failed = (reason: string, cause?: unknown) =>
    cause === undefined ? new ForkError({ reason }) : new ForkError({ reason, cause });

  /** Output goes to the build log, never into an error: it can name the repository's address. */
  const run = Effect.fn("ForkRuntime.run")(function* (input: {
    readonly doing: string;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd?: string;
    readonly timeout: Duration.Duration;
  }) {
    const result = yield* runner
      .run({
        command: input.command,
        args: input.args,
        cwd: input.cwd,
        timeout: input.timeout,
        outputMode: "truncate",
        // Nothing here can answer a prompt, so git and ssh fail instead of waiting for one.
        env: { GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -oBatchMode=yes" },
      })
      .pipe(Effect.mapError((cause) => failed(`Could not finish ${input.doing}.`, cause)));
    yield* fs
      .writeFileString(
        logPath,
        `$ ${input.command} ${input.args.slice(0, 2).join(" ")} (exit ${String(result.code)})\n${result.stdout}${result.stderr}\n`,
        { flag: "a" },
      )
      .pipe(Effect.ignore);
    if (result.code !== 0) {
      return yield* failed(`Could not finish ${input.doing}. The output is in ${logPath}.`);
    }
    return result.stdout;
  });

  const resolveHead: ForkRuntime["Service"]["resolveHead"] = Effect.fn("ForkRuntime.resolveHead")(
    function* (source) {
      const label = forkSourceLabel(source);
      const listed = yield* run({
        doing: `reading ${label} with git`,
        command: "git",
        args: ["ls-remote", "--", source.repository, `refs/heads/${source.branch}`],
        timeout: Duration.seconds(30),
      });
      const commit = /^([0-9a-f]{40,64})\s/.exec(listed)?.[1];
      if (commit === undefined || !isForkCommit(commit)) {
        return yield* failed(`${label} has no ${source.branch} branch.`);
      }
      return commit;
    },
  );

  const findBuild = Effect.fn("ForkRuntime.findBuild")(function* (
    commit: string,
    newerThan: string | undefined,
  ) {
    const versions = yield* fs
      .readDirectory(pinnedRuntimeVersionsDir(path, config.baseDir))
      .pipe(Effect.orElseSucceed(() => []));
    const newestFirst = versions
      .filter(
        (version) =>
          forkBuildCommitOf(version) === commit &&
          // The floor itself is this commit when the service already runs it: reuse, not rebuild.
          (newerThan === undefined ||
            version === newerThan ||
            compareExactServiceVersions(version, newerThan) > 0),
      )
      .toSorted((left, right) => compareExactServiceVersions(right, left));
    for (const version of newestFirst) {
      const paths = pinnedRuntimePaths(path, config.baseDir, version, platform);
      const sentinel = yield* fs.readFileString(paths.sentinelPath).pipe(Effect.option);
      if (Option.isSome(sentinel) && sentinel.value.trim() === version) return { version, paths };
    }
    return undefined;
  });

  const build = Effect.fn("ForkRuntime.build")(function* (
    input: Parameters<ForkRuntime["Service"]["prepare"]>[0],
  ) {
    const label = forkSourceLabel(input.source);
    const missing: Array<string> = [];
    for (const tool of BUILD_TOOLS) {
      const found = yield* resolveCommandPath(tool).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => null),
      );
      if (found === null) missing.push(tool);
    }
    if (missing.length > 0) {
      return yield* failed(
        `A fork is built on this machine, which needs git, Vite+ (vp), and Rust (cargo). Not found on PATH: ${missing.join(", ")}.`,
      );
    }

    const sourceDir = path.join(workDir, "source");
    const outputDir = path.join(workDir, "out");
    yield* fs.makeDirectory(config.logsDir, { recursive: true }).pipe(Effect.ignore);
    yield* fs.writeFileString(logPath, "").pipe(Effect.ignore);
    // A build that crashed leaves its checkout; builds never start from a used directory.
    yield* fs.remove(sourceDir, { recursive: true, force: true }).pipe(
      Effect.andThen(fs.remove(outputDir, { recursive: true, force: true })),
      Effect.andThen(fs.makeDirectory(sourceDir, { recursive: true })),
      Effect.mapError((cause) => failed(`Could not prepare ${workDir}.`, cause)),
    );

    input.onStage?.("fetch");
    const git = (doing: string, args: ReadonlyArray<string>) =>
      run({ doing, command: "git", args, cwd: sourceDir, timeout: GIT_TIMEOUT });
    // Git cannot fetch a commit into a repository of the other hash format.
    yield* git("preparing the checkout", [
      "init",
      "--quiet",
      `--object-format=${input.commit.length === 64 ? "sha256" : "sha1"}`,
    ]);
    // The exact commit, so a branch that moved since the check never changes what is built.
    yield* git(`fetching ${label}`, [
      "fetch",
      "--quiet",
      "--depth",
      "1",
      "--",
      input.source.repository,
      input.commit,
    ]);
    yield* git("checking out the commit", ["checkout", "--quiet", "--detach", "FETCH_HEAD"]);
    const head = (yield* git("checking the commit", ["rev-parse", "HEAD"])).trim();
    if (head !== input.commit) {
      return yield* failed(`${label} did not return commit ${input.commit}.`);
    }

    const baseVersion = yield* fs
      .readFileString(path.join(sourceDir, "apps/server/package.json"))
      .pipe(
        Effect.flatMap(decodeManifestVersion),
        Effect.map((manifest) => manifest.version),
        Effect.orElseSucceed(() => undefined),
      );
    // A clock set back must not make this build older than the one it replaces.
    const builtAfter = forkBuildTimeOf(input.newerThan) ?? 0;
    const version =
      baseVersion === undefined
        ? undefined
        : forkBuildVersion({
            baseVersion,
            builtAtSeconds: Math.max((yield* Clock.currentTimeMillis) / 1000, builtAfter + 1),
            commit: input.commit,
          });
    const canBuild = yield* fs
      .exists(path.join(sourceDir, BUILD_SCRIPT))
      .pipe(Effect.orElseSucceed(() => false));
    if (version === undefined || !canBuild) {
      return yield* failed(
        `${label} cannot build itself for \`t3 fork\`: it has no ${BUILD_SCRIPT}. Merge the latest T3 Code main into it.`,
      );
    }

    // Known before the long build: the launcher only moves to a newer version.
    if (
      input.newerThan !== undefined &&
      compareExactServiceVersions(version, input.newerThan) <= 0
    ) {
      return yield* failed(
        `${label} is now at version ${baseVersion}, which is older than the one running. Run \`t3 update --allow-downgrade\` on this machine to move to it.`,
      );
    }

    input.onStage?.("install");
    yield* run({
      doing: "installing the fork's dependencies",
      command: "vp",
      args: ["install", "--frozen-lockfile"],
      cwd: sourceDir,
      timeout: BUILD_TIMEOUT,
    });
    input.onStage?.("build");
    yield* run({
      doing: "building the fork",
      command: "vp",
      args: ["node", BUILD_SCRIPT, "--version", version, "--output-dir", outputDir],
      cwd: sourceDir,
      timeout: BUILD_TIMEOUT,
    });
    const archive = (yield* fs.readDirectory(outputDir).pipe(Effect.orElseSucceed(() => [])))[0];
    if (archive === undefined) return yield* failed("The fork's build produced no archive.");

    input.onStage?.("validate");
    const paths = yield* ensurePinnedRuntimeInstalled({
      baseDir: config.baseDir,
      version,
      fs,
      path,
      runner,
      httpClient,
      platform,
      arch,
      archivePath: path.join(outputDir, archive),
      validate: (staged) => input.validate({ version, paths: staged }),
    }).pipe(
      Effect.catchTags({
        PinnedRuntimeInstallError: (error) =>
          Effect.fail(failed(`The fork's build did not pass its checks: ${error.message}`, error)),
      }),
    );
    return { version, paths };
  });

  const validated = (
    input: Parameters<ForkRuntime["Service"]["prepare"]>[0],
    found: ForkBuild,
  ): Effect.Effect<ForkBuild, ForkError | PinnedRuntimePreflightBlockedError> => {
    input.onStage?.("cached");
    return input.validate(found).pipe(
      Effect.catchTags({
        PinnedRuntimeInstallError: (error) =>
          Effect.fail(failed(`The fork's build did not pass its checks: ${error.message}`, error)),
      }),
      Effect.as(found),
    );
  };

  const prepare: ForkRuntime["Service"]["prepare"] = Effect.fn("ForkRuntime.prepare")(
    function* (input) {
      if (!isForkCommit(input.commit)) {
        return yield* failed(`'${input.commit}' is not a commit.`);
      }
      const found = yield* findBuild(input.commit, input.newerThan);
      if (found !== undefined) return yield* validated(input, found);
      return yield* Effect.acquireUseRelease(
        Effect.tryPromise({
          try: () => acquireServiceSelectionLock(path.join(workDir, "build")),
          catch: () =>
            failed("Another fork build is running for this T3 home. Try again when it finishes."),
        }),
        () =>
          Effect.gen(function* () {
            // Another process may have finished this commit while this one waited.
            const built = yield* findBuild(input.commit, input.newerThan);
            return built !== undefined ? yield* validated(input, built) : yield* build(input);
          }).pipe(
            Effect.ensuring(
              fs
                .remove(path.join(workDir, "source"), { recursive: true, force: true })
                .pipe(
                  Effect.andThen(
                    fs.remove(path.join(workDir, "out"), { recursive: true, force: true }),
                  ),
                  Effect.ignore,
                ),
            ),
          ),
        (release) => Effect.sync(release),
      );
    },
  );

  return ForkRuntime.of({ resolveHead, prepare });
});

export const layer = (config: { readonly baseDir: string; readonly logsDir: string }) =>
  Layer.effect(ForkRuntime, make(config));
