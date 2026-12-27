import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ForkError } from "./forkHome.ts";
import { FORK_CHECKOUT_PREFIX, pinnedRuntimeVersionsDir } from "./pinnedRuntime.ts";

const decodeManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);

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
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const typed = input.repository.trim();
  const repository = /^[^/\s:@\\]+\.[^/\s:@\\]+\//.test(typed) ? `https://${typed}` : typed;
  if (withoutRemoteUrlCredentials(repository) !== repository) {
    return yield* new ForkError({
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
            new ForkError({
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
      fs.makeTempDirectoryScoped({ directory: versionsDir, prefix: FORK_CHECKOUT_PREFIX }),
    ),
    Effect.mapError(
      (cause) => new ForkError({ reason: `Could not write to ${versionsDir}.`, cause }),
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
  const notAFork = (cause: unknown) =>
    new ForkError({ reason: `${repository} is not a fork of T3 Code.`, cause });
  // Reading a file downloads it, so this can ask for a passphrase too.
  const git = Effect.fn("cloud.fork_build.git")(function* (args: ReadonlyArray<string>) {
    const resolved = yield* resolveSpawnCommand("git", ["-C", checkout, ...args]);
    const output = yield* spawner.string(
      ChildProcess.make(resolved.command, resolved.args, { ...terminal, stderr: "inherit" }),
    );
    return output.trim();
  }, Effect.mapError(notAFork));
  const [commit = "", committedAt] = (yield* git(["log", "-1", "--format=%H %ct"])).split(" ");
  const manifest = yield* git(["show", "HEAD:apps/server/package.json"]).pipe(
    Effect.flatMap(decodeManifest),
    Effect.mapError(notAFork),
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
        (cause) => new ForkError({ reason: "The fork's build made no archive.", cause }),
      ),
    );
  });
  return {
    // Git made a local path absolute.
    repository: yield* git(["config", "--get", "remote.origin.url"]),
    version,
    archive,
  };
});
