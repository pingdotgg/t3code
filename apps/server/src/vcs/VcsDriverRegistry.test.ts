import { assert, it, describe } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";

import * as VcsProcess from "./VcsProcess.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const normalizeGitArgs = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args[0] === "-C" && args.length >= 2 ? args.slice(2) : args;

const DETECT_COMMAND = "rev-parse --is-inside-work-tree --show-toplevel --git-common-dir";

describe("VcsDriverRegistry", () => {
  const makeDiskBackedLayer = (rootDir: string, calls: string[]) =>
    VcsDriverRegistry.layer.pipe(
      Layer.provide(
        Layer.effect(
          VcsProcess.VcsProcess,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            return VcsProcess.VcsProcess.of({
              run: (input) =>
                Effect.gen(function* () {
                  const command = normalizeGitArgs(input.args).join(" ");
                  calls.push(command);
                  let repoDir: string | null = input.cwd;
                  while (repoDir !== null && !(yield* fs.exists(path.join(repoDir, ".git")))) {
                    repoDir = repoDir === rootDir ? null : path.dirname(repoDir);
                  }
                  if (repoDir === null) {
                    return {
                      ...processOutput(""),
                      exitCode: ChildProcessSpawner.ExitCode(128),
                      stderr: "fatal: not a git repository",
                    };
                  }
                  if (command === DETECT_COMMAND) {
                    return processOutput(
                      `true\n${repoDir}\n${path.relative(input.cwd, path.join(repoDir, ".git"))}\n`,
                    );
                  }
                  return processOutput("");
                }).pipe(Effect.orDie),
            });
          }),
        ),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

  it.effect("detects a repository created after a negative lookup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-" });
      const calls: string[] = [];

      yield* Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        assert.equal(yield* registry.detect({ cwd: repoDir }), null);

        yield* fs.makeDirectory(path.join(repoDir, ".git"));

        const [preparation, foreground] = yield* Effect.all(
          [
            registry
              .detect({ cwd: repoDir })
              .pipe(Effect.provideService(VcsProcess.CheckpointPreparation, true)),
            registry.detect({ cwd: repoDir, requestedKind: "git" }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(preparation?.repository.rootPath, repoDir);
        assert.equal(foreground?.repository.rootPath, repoDir);
        assert.equal((yield* registry.resolve({ cwd: repoDir })).repository.rootPath, repoDir);
        assert.equal(calls.filter((call) => call === DETECT_COMMAND).length, 3);
      }).pipe(Effect.provide(makeDiskBackedLayer(repoDir, calls)));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("stops returning a linked worktree after its .git file is removed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-" });
      const rootDir = yield* fs.realPath(tempDir);
      const repoDir = path.join(rootDir, "repo");
      const worktree = path.join(rootDir, "worktree");
      const cwd = path.join(worktree, "packages", "app");
      const git = (args: ReadonlyArray<string>) =>
        vcsProcess.run({ operation: "test.git", command: "git", cwd: rootDir, args });

      yield* git(["init", repoDir]);
      yield* git(["-C", repoDir, "config", "user.name", "Test"]);
      yield* git(["-C", repoDir, "config", "user.email", "test@example.com"]);
      yield* git(["-C", repoDir, "commit", "--allow-empty", "--no-gpg-sign", "-m", "initial"]);
      yield* git(["-C", repoDir, "worktree", "add", "--detach", worktree]);
      yield* fs.makeDirectory(cwd, { recursive: true });
      assert.isNotNull(yield* registry.detect({ cwd }));

      yield* fs.remove(path.join(worktree, ".git"));

      assert.isNull(yield* registry.detect({ cwd }));
    }).pipe(
      Effect.provide(
        VcsDriverRegistry.layer.pipe(
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});
