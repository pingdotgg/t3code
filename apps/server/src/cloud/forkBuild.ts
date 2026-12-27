import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { pinnedRuntimeVersionsDir } from "./pinnedRuntime.ts";

/** Marks a T3 home that `t3 fork` builds from a repository instead of downloading releases. */
const FORK_FILE = "fork.json";
const ForkFile = Schema.fromJsonString(Schema.Struct({ repository: Schema.NonEmptyString }));
const decodeForkFile = Schema.decodeUnknownEffect(ForkFile);
const encodeForkFile = Schema.encodeEffect(ForkFile);
const decodeManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);

export class ForkBuildError extends Schema.TaggedError<ForkBuildError>()("ForkBuildError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export const isForkBuild = (version: string) => /^\d+\.\d+\.\d+-fork\./.test(version);

/** The repository `baseDir` is built from; undefined when it follows releases. */
export const readForkRepository = Effect.fn("cloud.fork_build.read_repository")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(baseDir, FORK_FILE);
  return yield* Effect.gen(function* () {
    if (!(yield* fs.exists(file))) return undefined;
    return (yield* decodeForkFile(yield* fs.readFileString(file))).repository;
  }).pipe(
    Effect.mapError((cause) => new ForkBuildError({ reason: `Could not read ${file}.`, cause })),
  );
});

/** Makes `baseDir` follow `repository`, or releases when it is undefined. */
export const followRepository = Effect.fn("cloud.fork_build.follow_repository")(function* (
  baseDir: string,
  repository: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(baseDir, FORK_FILE);
  yield* (
    repository === undefined
      ? fs.remove(filePath, { force: true })
      : encodeForkFile({ repository }).pipe(
          Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
        )
  ).pipe(
    Effect.mapError(
      (cause) => new ForkBuildError({ reason: `Could not change ${filePath}.`, cause }),
    ),
  );
});

export const RELEASE_REFUSAL =
  "This T3 home runs a fork of T3 Code. On its machine, run `t3 update` to build the fork's newest commit, or `t3 fork --reset` to go back to releases.";

/**
 * Why a release must not take over `baseDir`; undefined when it follows releases. Migrations
 * cannot tell: a fork can change what it stores without adding one.
 */
export const releaseRefusal = Effect.fn("cloud.fork_build.release_refusal")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.exists(path.join(baseDir, FORK_FILE)).pipe(
    Effect.orElseSucceed(() => true),
    Effect.map((onFork) => (onFork ? RELEASE_REFUSAL : undefined)),
  );
});

/**
 * The newest commit of `repository`'s default branch: its version, and the build that makes its
 * archive. Only the build downloads the files and runs the fork's code.
 */
export const fetchFork = Effect.fn("cloud.fork_build.fetch")(function* (input: {
  readonly baseDir: string;
  readonly repository: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const typed = input.repository.trim();
  const repository = /^[^/\s:@\\]+\.[^/\s:@\\]+\//.test(typed) ? `https://${typed}` : typed;
  if (withoutRemoteUrlCredentials(repository) !== repository) {
    return yield* new ForkBuildError({
      reason:
        "Remove the login from the repository URL. t3 uses your Git credential helper or SSH agent.",
    });
  }

  const run = Effect.fn("cloud.fork_build.run")(
    function* (command: string, args: ReadonlyArray<string>, options: ChildProcess.CommandOptions) {
      const resolved = yield* resolveSpawnCommand(command, args);
      const exitCode = yield* spawner.exitCode(
        ChildProcess.make(resolved.command, resolved.args, {
          ...options,
          shell: resolved.shell,
          stdout: "inherit",
          stderr: "inherit",
        }),
      );
      if (exitCode !== 0) return yield* Effect.fail(`exited with code ${exitCode}`);
    },
    (effect, command, args) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ForkBuildError({
              reason: `\`${command} ${args[0]}\` failed; its output is above. Nothing was switched. A fork build needs Git, Vite+ (vp), and Rust (cargo) on this machine, and a fork that is up to date with T3 Code.`,
              cause,
            }),
        ),
      ),
  );
  // Git keeps the terminal, so it can ask for a passphrase or to trust a new host.
  const terminal = { stdin: "inherit", detached: false } as const;

  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  // Pruning clears staging directories, so it also clears a build that lost power.
  const checkout = yield* fs.makeDirectory(versionsDir, { recursive: true }).pipe(
    Effect.andThen(
      fs.makeTempDirectoryScoped({ directory: versionsDir, prefix: ".staging-fork-" }),
    ),
    Effect.mapError(
      (cause) => new ForkBuildError({ reason: `Could not write to ${versionsDir}.`, cause }),
    ),
  );
  yield* run(
    "git",
    [
      "clone",
      "--quiet",
      "--depth=1",
      "--filter=blob:none",
      "--no-checkout",
      "--",
      repository,
      checkout,
    ],
    terminal,
  );
  const git = (...args: ReadonlyArray<string>) =>
    runner.run({ command: "git", args: ["-C", checkout, ...args] }).pipe(
      Effect.filterOrFail((result) => result.code === 0),
      Effect.map((result) => result.stdout.trim()),
      Effect.mapError(
        (cause) => new ForkBuildError({ reason: `${repository} is not a fork of T3 Code.`, cause }),
      ),
    );
  const [commit = "", committedAt] = (yield* git("log", "-1", "--format=%H %ct")).split(" ");
  const manifest = yield* git("show", "HEAD:apps/server/package.json").pipe(
    Effect.flatMap(decodeManifest),
    Effect.mapError(
      (cause) => new ForkBuildError({ reason: `${repository} is not a fork of T3 Code.`, cause }),
    ),
  );
  // Commits of a fork often share a manifest version. The commit time orders them, and the same
  // commit is the same version everywhere.
  const version = `${manifest.version.replace(/[-+].*$/, "")}-fork.${committedAt}+${commit.slice(0, 12)}`;

  const archive = Effect.gen(function* () {
    const outputDir = path.join(checkout, "release-cli");
    yield* run("git", ["checkout", "--quiet", "HEAD"], { ...terminal, cwd: checkout });
    yield* run("vp", ["install", "--frozen-lockfile"], { cwd: checkout });
    yield* run(
      "vp",
      [
        "node",
        "scripts/build-cli-archive.ts",
        "local",
        "--version",
        version,
        "--output-dir",
        outputDir,
      ],
      { cwd: checkout },
    );
    return yield* fs.readDirectory(outputDir).pipe(
      Effect.flatMap(([file = ""]) => fs.readFile(path.join(outputDir, file))),
      Effect.mapError(
        (cause) => new ForkBuildError({ reason: "The fork's build made no archive.", cause }),
      ),
    );
  });
  return {
    // Git made a local path absolute.
    repository: yield* git("config", "--get", "remote.origin.url"),
    version,
    archive,
  };
});
