import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { withTurnStartLease } from "../workspace/workspaceLease.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

const layerGitWorkflow = (platformLayer: Layer.Layer<never> = Layer.empty) =>
  GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(VcsDriverRegistry.layer),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-workflow-" }).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(platformLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(Effect.scoped, Effect.provide(layerGitWorkflow())),
  );

  it.effect("lets a turn start while an automatic pull waits for the remote", () =>
    Effect.gen(function* () {
      const remoteWaiting = yield* Deferred.make<void>();
      const remoteAnswers = yield* Deferred.make<void>();
      let remoteStalls = false;
      const stallRemote = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.map(ChildProcessSpawner.ChildProcessSpawner, (delegate) =>
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (
                remoteStalls &&
                ChildProcess.isStandardCommand(command) &&
                command.args.some((arg) => arg === "pull" || arg === "fetch")
              ) {
                yield* Deferred.succeed(remoteWaiting, undefined);
                yield* Deferred.await(remoteAnswers);
              }
              return yield* delegate.spawn(command);
            }),
          ),
        ),
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const remote = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-stalled-remote-" });
        const cwd = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-stalled-pull-" }),
        );
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (const args of [
          ["init", "--bare", "-b", "main", remote],
          ["init", "-b", "main"],
          ["remote", "add", "origin", remote],
          ["commit", "--allow-empty", "-m", "base"],
          ["commit", "--allow-empty", "-m", "upstream"],
          ["push", "-u", "origin", "main"],
          ["push", "origin", "main:refs/tags/v2"],
          ["reset", "--keep", "HEAD~1"],
        ]) {
          yield* driver.execute({
            operation: "test.setupRepo",
            cwd,
            args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
          });
        }

        remoteStalls = true;
        const pull = yield* workflow.autoPullDefaultBranch(cwd, "main").pipe(Effect.forkChild);
        // A pull that needs no second fetch finishes without waiting for the remote.
        yield* Effect.raceFirst(Deferred.await(remoteWaiting), Fiber.await(pull));

        const turnStart = yield* withTurnStartLease(cwd, Effect.succeed("started")).pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.succeed("blocked by the pull"),
          }),
          TestClock.withLive,
        );
        yield* Deferred.succeed(remoteAnswers, undefined);
        assert.deepEqual(yield* Fiber.join(pull), {
          status: "pulled",
          refName: "main",
          upstreamRef: "origin/main",
        });
        assert.equal(turnStart, "started");
        // Status fetches leave tags out, so the pull has to bring them.
        assert.isTrue(yield* workflow.hasRefNamed({ cwd, refName: "v2" }));
      }).pipe(
        Effect.ensuring(Deferred.succeed(remoteAnswers, undefined)),
        Effect.provide(layerGitWorkflow(stallRemote)),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("automatically pulls what the remote has now, past an unrelated locked ref", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const remote = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-locked-remote-" });
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-locked-pull-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const git = (...args: ReadonlyArray<string>) =>
        driver
          .execute({
            operation: "test.setupRepo",
            cwd,
            args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
          })
          .pipe(Effect.map((result) => result.stdout.trim()));
      yield* git("init", "--bare", "-b", "main", remote);
      yield* git("init", "-b", "main");
      yield* git("remote", "add", "origin", remote);
      yield* git("commit", "--allow-empty", "-m", "base");
      yield* git("commit", "--allow-empty", "-m", "withdrawn");
      yield* git("push", "-u", "origin", "main");
      yield* git("reset", "--keep", "HEAD~1");
      // Pushing to the path leaves origin/main on the withdrawn commit.
      yield* git("commit", "--allow-empty", "-m", "replacement");
      const replacement = yield* git("rev-parse", "HEAD");
      yield* git("push", "--force", remote, "main", "main:refs/heads/other");
      yield* git("reset", "--keep", "HEAD~1");
      assert.notEqual(yield* git("rev-parse", "origin/main"), replacement);
      yield* fileSystem.writeFileString(path.join(cwd, ".git/refs/remotes/origin/other.lock"), "");
      assert.deepEqual(yield* workflow.autoPullDefaultBranch(cwd, "main"), {
        status: "pulled",
        refName: "main",
        upstreamRef: "origin/main",
      });
      assert.equal(yield* git("rev-parse", "HEAD"), replacement);
    }).pipe(Effect.scoped, Effect.provide(layerGitWorkflow())),
  );

  // Status polls on a WSL drive mount relax the stat check while the index refresh runs.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "shows a WSL drive checkout's hidden edit once a slow refresh finishes, and never pulls over it",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const remote = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wsl-remote-" });
        const mountPoint = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wsl-drive-" }),
        );
        // The first refresh is held until released; any later one counts as slow and never ends.
        const refreshHeld = yield* Deferred.make<void>();
        const releaseRefresh = yield* Deferred.make<void>();
        const laterRefreshStarted = yield* Deferred.make<void>();
        const testDone = yield* Deferred.make<void>();
        let refreshes = 0;
        let released = false;
        const holdRefreshes = Layer.effect(
          ChildProcessSpawner.ChildProcessSpawner,
          Effect.map(ChildProcessSpawner.ChildProcessSpawner, (delegate) =>
            ChildProcessSpawner.make((command) =>
              Effect.map(delegate.spawn(command), (handle) => {
                if (!ChildProcess.isStandardCommand(command) || !command.args.includes("--refresh"))
                  return handle;
                const hold =
                  ++refreshes === 1
                    ? Deferred.succeed(refreshHeld, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseRefresh)),
                      )
                    : released
                      ? Deferred.succeed(laterRefreshStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(testDone)),
                        )
                      : Effect.void;
                return ChildProcessSpawner.makeHandle({
                  ...handle,
                  exitCode: hold.pipe(Effect.andThen(handle.exitCode)),
                });
              }),
            ),
          ),
        );
        const onWslDrive = Layer.mergeAll(
          holdRefreshes,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, (delegate) => ({
              ...delegate,
              readFileString: (path: string, encoding?: string) =>
                path === "/proc/self/mountinfo"
                  ? Effect.succeed(
                      [
                        "1 0 8:32 / / rw,relatime - ext4 /dev/sdc rw",
                        `2 1 0:52 / ${mountPoint} rw - 9p C:\\134 rw,aname=drvfs;path=C:\\`,
                      ].join("\n"),
                    )
                  : delegate.readFileString(path, encoding),
            })),
          ),
        ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

        yield* Effect.gen(function* () {
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const workflow = yield* GitWorkflowService.GitWorkflowService;
          const path = yield* Path.Path;
          const git = (cwd: string, args: ReadonlyArray<string>) =>
            driver
              .execute({
                operation: "test.setupRepo",
                cwd,
                args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
              })
              .pipe(Effect.map((result) => result.stdout.trim()));
          const cwd = path.join(mountPoint, "repo");
          const assetPath = path.join(cwd, "asset.txt");
          yield* git(remote, ["init", "--bare", "-b", "main"]);
          yield* git(mountPoint, ["init", "-b", "main", "repo"]);
          // The host's own Git config may already relax the stat check; pin Git's default.
          yield* git(cwd, ["config", "core.checkStat", "default"]);
          yield* git(cwd, ["config", "core.trustctime", "true"]);
          yield* fileSystem.writeFileString(assetPath, "original\n");
          // An mtime older than the index keeps Git's racy-entry check from reading the file anyway.
          yield* fileSystem.utimes(assetPath, 1, 1);
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "asset"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "upstream"]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* git(cwd, ["reset", "--keep", "HEAD~1"]);
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          // Same size and mtime, new inode and contents.
          yield* fileSystem.writeFileString(`${assetPath}.copy`, "modified\n");
          yield* fileSystem.utimes(`${assetPath}.copy`, 1, 1);
          yield* fileSystem.rename(`${assetPath}.copy`, assetPath);

          const poll = yield* driver
            .statusDetailsLocal(cwd, { includeNumstat: false })
            .pipe(Effect.forkChild);
          yield* Deferred.await(refreshHeld);
          yield* TestClock.adjust("3 seconds");
          assert.isFalse((yield* Fiber.join(poll)).hasWorkingTreeChanges);

          assert.equal(yield* workflow.autoPullDefaultBranch(cwd, "main"), "working-tree-changes");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);

          // The refresh leaves the dirty entry stale, so the index stays byte for byte the same.
          released = true;
          yield* Deferred.succeed(releaseRefresh, undefined);
          for (const _ of [1, 2]) {
            const status = yield* Effect.raceFirst(
              driver.statusDetailsLocal(cwd),
              Deferred.await(laterRefreshStarted).pipe(
                Effect.andThen(Effect.die("a poll waited on another timed index refresh")),
              ),
            );
            assert.deepStrictEqual(status.workingTree.files, [
              { path: "asset.txt", insertions: 1, deletions: 1 },
            ]);
          }
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(releaseRefresh, undefined).pipe(
              Effect.andThen(Deferred.succeed(testDone, undefined)),
            ),
          ),
          Effect.provide(layerGitWorkflow(onWslDrive)),
        );
      }).pipe(Effect.scoped),
  );
});
