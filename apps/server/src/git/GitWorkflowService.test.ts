import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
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

import { GitCommandError } from "@t3tools/contracts/git";
import {
  withGitCheckoutLease,
  withTurnStartLease,
  workspaceKey,
} from "../workspace/workspaceLease.ts";
import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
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
  it.effect("a disconnect cancels a waiting branch switch but lets a started one finish", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const git = yield* GitVcsDriver.GitVcsDriver;
      yield* git.execute({ operation: "test.init", cwd, args: ["init", "-b", "main"] });
      for (const action of ["switch", "create and switch"]) {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const events: string[] = [];
        const checkout = (refName: string) =>
          Effect.gen(function* () {
            events.push(refName);
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            events.push("finished");
            return { refName };
          });
        const services = yield* Layer.build(
          GitWorkflowService.layerGitOnly.pipe(Layer.provide(VcsDriverRegistry.layer), Layer.fresh),
        ).pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            switchRef: ({ refName }) => checkout(refName),
            // A post-checkout hook can fail after HEAD has moved.
            createRef: ({ refName }) =>
              Effect.gen(function* () {
                yield* checkout(refName);
                return yield* new GitCommandError({
                  operation: "test.createRef",
                  command: "git checkout",
                  cwd,
                  detail: "hook failed",
                });
              }),
          }),
        );
        const workflow = Context.get(services, GitWorkflowService.GitWorkflowService);
        const run = (refName: string, options: GitWorkflowService.GitWorkflowCheckoutOptions) =>
          action === "switch"
            ? workflow.switchRef({ cwd, refName }, options)
            : workflow.createRef({ cwd, refName, switchRef: true }, options);
        const refreshed = yield* Deferred.make<void>();
        const active = yield* Effect.forkChild(
          run("topic", {
            afterCheckout: Deferred.succeed(refreshed, undefined).pipe(Effect.asVoid),
          }),
        );
        yield* Effect.raceFirst(Deferred.await(started), Fiber.join(active));
        yield* Fiber.interrupt(active);
        const next = yield* Effect.forkChild(
          withGitCheckoutLease(
            cwd,
            Effect.sync(() => events.push("next")),
          ),
          { startImmediately: true },
        );
        // The competing fiber resumes first from the shared path lookup and reaches the lease.
        yield* workspaceKey(cwd);
        assert.deepEqual(events, ["topic"]);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(next);
        assert.deepEqual(events, ["topic", "finished", "next"]);
        yield* Deferred.await(refreshed);

        const checking = yield* Deferred.make<void>();
        const waiting = yield* Effect.forkChild(
          run("cancelled", {
            beforeCheckout: Deferred.succeed(checking, undefined).pipe(
              Effect.andThen(Effect.never),
            ),
          }),
        );
        yield* Deferred.await(checking);
        yield* Fiber.interrupt(waiting);
        yield* withGitCheckoutLease(cwd, Effect.void);
        assert.deepEqual(events, ["topic", "finished", "next"]);
      }
    }).pipe(Effect.scoped, Effect.provide(layerGitWorkflow())),
  );

  it.effect.each([
    // Git reads `-` as the previous branch, here topic.
    { hook: "post-checkout", action: "switch", refName: "-" },
    { hook: "post-index-change", action: "switch", refName: "topic" },
    { hook: "post-index-change", action: "create and switch", refName: "created" },
  ])(
    "an abandoned $action completes although its $hook hook is stuck",
    ({ hook, action, refName }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const cwd = path.join(root, "repo");
        const run = (...args: string[]) => git.execute({ operation: "test.git", cwd, args });
        const filtering = path.join(root, "filtering");
        const resume = path.join(root, "resume");
        const hooked = path.join(root, "hooked");
        const stuck = path.join(root, "stuck");
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        yield* spawner.exitCode(ChildProcess.make("mkfifo", [filtering, resume, hooked, stuck]));
        yield* fs.makeDirectory(cwd);
        yield* run("init", "-b", "main");
        yield* run("config", "user.email", "test@example.com");
        yield* run("config", "user.name", "Test");
        const commit = Effect.fnUntraced(function* (content: string) {
          yield* fs.writeFileString(path.join(cwd, "z.slow"), content);
          yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.slow filter=slow\n");
          yield* fs.writeFileString(path.join(cwd, "edited.txt"), "committed");
          yield* run("add", ".");
          yield* run("commit", "-m", content);
        });
        yield* commit("main");
        yield* run("checkout", "-b", "topic");
        yield* commit("topic");
        yield* run("checkout", "main");
        yield* fs.writeFileString(path.join(cwd, "edited.txt"), "local edit");
        yield* run(
          "config",
          "filter.slow.smudge",
          `echo started > '${filtering}'; cat '${resume}' > /dev/null; cat`,
        );
        const hookPath = path.join(cwd, ".git/hooks", hook);
        yield* fs.writeFileString(
          hookPath,
          `#!/bin/sh\necho started > '${hooked}'\ncat '${stuck}'\n`,
        );
        yield* fs.chmod(hookPath, 0o755);

        const refreshed = yield* Deferred.make<void>();
        const options = {
          afterCheckout: Deferred.succeed(refreshed, undefined).pipe(Effect.asVoid),
        };
        if (action === "switch") {
          const active = yield* Effect.forkChild(workflow.switchRef({ cwd, refName }, options));
          yield* fs.readFileString(filtering);
          yield* Fiber.interrupt(active);
          yield* fs.writeFileString(resume, "go");
          yield* fs.readFileString(hooked);
        } else {
          const active = yield* Effect.forkChild(
            workflow.createRef({ cwd, refName, switchRef: true }, options),
          );
          yield* fs.readFileString(hooked);
          yield* Fiber.interrupt(active);
        }

        yield* withTurnStartLease(cwd, Effect.void);
        yield* withGitCheckoutLease(cwd, Effect.void);
        yield* Deferred.await(refreshed);
        yield* fs.remove(hookPath);
        const target = action === "switch" ? "topic" : "created";
        assert.equal((yield* run("branch", "--show-current")).stdout.trim(), target);
        assert.equal((yield* run("status", "--porcelain")).stdout, " M edited.txt\n");
        assert.equal(
          yield* fs.readFileString(path.join(cwd, "z.slow")),
          action === "switch" ? "topic" : "main",
        );
        assert.equal(yield* fs.readFileString(path.join(cwd, "edited.txt")), "local edit");
        assert.isFalse(yield* fs.exists(path.join(cwd, ".git/index.lock")));
      }).pipe(Effect.scoped, Effect.provide(layerGitWorkflow()), TestClock.withLive),
  );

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
