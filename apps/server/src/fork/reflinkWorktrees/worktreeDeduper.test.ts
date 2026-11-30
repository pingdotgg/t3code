import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../../config.ts";
import * as CheckoutCloner from "../../vcs/CheckoutCloner.ts";
import { makeGitVcsDriverCore } from "../../vcs/GitVcsDriverCore.ts";
import { CHECKOUT_CACHE_FOLDER, homeKey, inRootCacheDir } from "./checkoutCacheSites.ts";
import { WorktreeDeduperCommand } from "./worktreeDeduper.ts";

const ENTRY_NAME = /^[0-9a-f]{40}-[0-9a-f]{16}$/;

const layerTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-worktree-deduper-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

let testId = 0;

const setupFixture = (options: {
  readonly withTool: boolean;
  readonly exitCode?: number;
  readonly platform?: NodeJS.Platform;
}) =>
  Effect.gen(function* () {
    const commandName = `t3-test-worktree-deduper-${process.pid}-${++testId}`;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const hostEnv = yield* HostProcess.Environment;

    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-deduper-" }),
    );
    const binDir = path.join(root, "bin");
    const logPath = path.join(root, "deduper.log");
    const repo = path.join(root, "repo");
    const worktreesRoot = path.join(root, "worktrees");
    yield* fileSystem.makeDirectory(binDir, { recursive: true });
    yield* fileSystem.makeDirectory(repo, { recursive: true });
    yield* fileSystem.makeDirectory(worktreesRoot, { recursive: true });

    const basePath = hostEnv.PATH ?? "";
    // Always keep binDir on PATH so live install tests exercise an unchanged PATH string.
    const env: NodeJS.ProcessEnv = {
      ...hostEnv,
      PATH: `${binDir}:${basePath}`,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };

    const runProcess = (command: string, args: ReadonlyArray<string>, cwd?: string) =>
      baseSpawner
        .spawn(
          ChildProcess.make(command, [...args], {
            ...(cwd !== undefined ? { cwd } : {}),
            env,
            extendEnv: false,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
          }),
        )
        .pipe(
          Effect.flatMap((handle) => handle.exitCode),
          Effect.scoped,
          Effect.flatMap((code) =>
            code === 0 ? Effect.void : Effect.die(`${command} exited with code ${code}`),
          ),
        );

    const copyClone = (source: string, destination: string) =>
      runProcess("cp", ["-a", source, destination]).pipe(
        Effect.mapError(
          (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
        ),
        Effect.catchDefect((cause) =>
          Effect.fail(new CheckoutCloner.CheckoutCloneError({ source, destination, cause })),
        ),
      );

    const installFakeDeduper = (exitCode = 0) =>
      Effect.gen(function* () {
        const scriptPath = path.join(binDir, commandName);
        yield* fileSystem.writeFileString(
          scriptPath,
          [
            "#!/bin/sh",
            `printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}`,
            exitCode === 0 ? "exit 0" : `echo "dedupe boom" >&2; exit ${exitCode}`,
          ].join("\n"),
        );
        yield* fileSystem.chmod(scriptPath, 0o755);
      });

    if (options.withTool) {
      yield* installFakeDeduper(options.exitCode ?? 0);
    }

    yield* runProcess("git", ["init", "-q", "-b", "main"], repo);
    yield* runProcess("git", ["config", "user.name", "Test"], repo);
    yield* runProcess("git", ["config", "user.email", "test@test.com"], repo);
    yield* fileSystem.writeFileString(path.join(repo, "README.md"), "# test\n");
    yield* fileSystem.writeFileString(path.join(repo, "other.txt"), "other\n");
    yield* runProcess("git", ["add", "."], repo);
    yield* runProcess("git", ["commit", "-qm", "initial"], repo);

    const cachePublished = yield* Deferred.make<void>();
    const cacheCleared = yield* Deferred.make<void>();
    const dedupeDone = yield* Deferred.make<void>();
    const spawned: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      const isDeduper =
        ChildProcess.isStandardCommand(command) && command.command.endsWith(commandName);
      if (ChildProcess.isStandardCommand(command)) {
        spawned.push({ command: command.command, args: command.args.map(String) });
      }
      return baseSpawner
        .spawn(command)
        .pipe(
          Effect.tap((handle) =>
            isDeduper
              ? Effect.forkDetach(
                  handle.exitCode.pipe(
                    Effect.ensuring(Deferred.succeed(dedupeDone, undefined)),
                    Effect.ignore,
                  ),
                )
              : Effect.void,
          ),
        );
    });

    const config = yield* ServerConfig.ServerConfig;
    const cacheDir = inRootCacheDir(
      worktreesRoot,
      homeKey(yield* fileSystem.realPath(config.stateDir)),
      path,
    );
    const wrappedFileSystem: FileSystem.FileSystem = {
      ...fileSystem,
      rename: (from, to) =>
        fileSystem.rename(from, to).pipe(
          Effect.tap(() => {
            if (from === cacheDir) return Deferred.succeed(cacheCleared, undefined);
            if (ENTRY_NAME.test(path.basename(to))) {
              return Deferred.succeed(cachePublished, undefined);
            }
            return Effect.void;
          }),
        ),
    };

    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(CheckoutCloner.CheckoutCloner, copyClone),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, wrappedFileSystem),
        Effect.provideService(WorktreeDeduperCommand, commandName),
        Effect.provideService(HostProcess.Environment, env),
        Effect.provideService(HostProcess.Platform, options.platform ?? "linux"),
      );

    const driver = yield* provide(makeGitVcsDriverCore());

    const create = (name: string, fastCheckout = true) => {
      const target = path.join(worktreesRoot, name);
      return provide(
        driver.createWorktree(
          { cwd: repo, refName: "main", newRefName: `feat/${name}`, path: target },
          { fastCheckout, worktreesDirectory: worktreesRoot },
        ),
      ).pipe(Effect.as(target));
    };

    const readLog = fileSystem.readFileString(logPath).pipe(
      Effect.map((content) => content.trim().split("\n").filter(Boolean)),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );

    const checkedOutWithGit = (worktreePath: string) =>
      spawned.some(
        (entry) =>
          entry.args.includes("add") &&
          entry.args.includes(worktreePath) &&
          !entry.args.includes("--no-checkout"),
      );

    return {
      commandName,
      fileSystem,
      path,
      repo,
      worktreesRoot,
      cacheDir,
      driver,
      provide,
      create,
      readLog,
      spawned,
      runProcess,
      installFakeDeduper,
      checkedOutWithGit,
      waitForDedupe: Deferred.await(dedupeDone),
      waitForCachePublished: Deferred.await(cachePublished),
      waitForCacheCleared: Deferred.await(cacheCleared),
    };
  });

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "git-worktree-add integration",
  () => {
    it.layer(layerTest)((it) => {
      it.effect(
        "disables the checkout cache and schedules git-worktree-add --dedupe-only when installed",
        () =>
          Effect.gen(function* () {
            const fixture = yield* setupFixture({ withTool: true });
            yield* fixture.provide(
              fixture.driver.applyWorktreeCheckoutSettings({
                enabled: true,
                current: fixture.worktreesRoot,
              }),
            );

            const wt = yield* fixture.create("one");
            yield* fixture.waitForDedupe;
            assert.isTrue(yield* fixture.fileSystem.exists(fixture.path.join(wt, "README.md")));
            assert.deepEqual(yield* fixture.readLog, [`--dedupe-only ${wt}`]);
            assert.isFalse(
              yield* fixture.fileSystem.exists(
                fixture.path.join(fixture.worktreesRoot, CHECKOUT_CACHE_FOLDER),
              ),
            );
          }),
      );

      it.effect("also schedules git-worktree-add --dedupe-only for sparse worktrees", () =>
        Effect.gen(function* () {
          const fixture = yield* setupFixture({ withTool: true });
          yield* fixture.fileSystem.writeFileString(
            fixture.path.join(fixture.repo, ".t3sparse"),
            "README.md\n",
          );
          yield* fixture.fileSystem.writeFileString(
            fixture.path.join(fixture.repo, "t3.json"),
            JSON.stringify({ worktreeSparsePatternsPath: ".t3sparse" }),
          );
          yield* fixture.runProcess("git", ["add", "."], fixture.repo);
          yield* fixture.runProcess("git", ["commit", "-qm", "enable sparse"], fixture.repo);
          yield* fixture.provide(
            fixture.driver.applyWorktreeCheckoutSettings({
              enabled: true,
              current: fixture.worktreesRoot,
            }),
          );

          const wt = yield* fixture.create("sparse");
          yield* fixture.waitForDedupe;
          assert.isTrue(yield* fixture.fileSystem.exists(fixture.path.join(wt, "README.md")));
          assert.isFalse(yield* fixture.fileSystem.exists(fixture.path.join(wt, "other.txt")));
          assert.deepEqual(yield* fixture.readLog, [`--dedupe-only ${wt}`]);
        }),
      );

      it.effect(
        "falls back to the built-in checkout cache and clones when git-worktree-add is absent",
        () =>
          Effect.gen(function* () {
            const fixture = yield* setupFixture({ withTool: false });
            yield* fixture.provide(
              fixture.driver.applyWorktreeCheckoutSettings({
                enabled: true,
                current: fixture.worktreesRoot,
              }),
            );

            const first = yield* fixture.create("first");
            assert.isTrue(fixture.checkedOutWithGit(first));
            yield* fixture.waitForCachePublished;

            const second = yield* fixture.create("second");
            assert.isFalse(fixture.checkedOutWithGit(second));
            assert.isTrue(yield* fixture.fileSystem.exists(fixture.path.join(second, "README.md")));
            assert.deepEqual(yield* fixture.readLog, []);
            assert.isTrue(
              fixture.spawned.every((entry) => !entry.command.endsWith(fixture.commandName)),
            );
          }),
      );

      it.effect("still succeeds when git-worktree-add exits non-zero", () =>
        Effect.gen(function* () {
          const fixture = yield* setupFixture({ withTool: true, exitCode: 1 });
          yield* fixture.provide(
            fixture.driver.applyWorktreeCheckoutSettings({
              enabled: true,
              current: fixture.worktreesRoot,
            }),
          );

          const wt = yield* fixture.create("non-zero");
          yield* fixture.waitForDedupe;
          assert.isTrue(yield* fixture.fileSystem.exists(fixture.path.join(wt, "README.md")));
          assert.deepEqual(yield* fixture.readLog, [`--dedupe-only ${wt}`]);
        }),
      );

      it.effect("skips both cache and git-worktree-add when fastCheckout is disabled", () =>
        Effect.gen(function* () {
          const fixture = yield* setupFixture({ withTool: true });
          yield* fixture.provide(
            fixture.driver.applyWorktreeCheckoutSettings({
              enabled: false,
              current: fixture.worktreesRoot,
            }),
          );

          const wt = yield* fixture.create("disabled", false);
          assert.isTrue(yield* fixture.fileSystem.exists(fixture.path.join(wt, "README.md")));
          assert.deepEqual(yield* fixture.readLog, []);
        }),
      );

      it.effect(
        "retires a prior checkout cache immediately when git-worktree-add is installed into PATH",
        () =>
          Effect.gen(function* () {
            const fixture = yield* setupFixture({ withTool: false });
            yield* fixture.provide(
              fixture.driver.applyWorktreeCheckoutSettings({
                enabled: true,
                current: fixture.worktreesRoot,
              }),
            );
            yield* fixture.create("before-install");
            yield* fixture.waitForCachePublished;
            const marker = fixture.path.join(fixture.cacheDir, "marker");
            yield* fixture.fileSystem.writeFileString(marker, "old");

            // Install into a directory already on PATH without changing the PATH string.
            yield* fixture.installFakeDeduper(0);

            const wt = yield* fixture.create("after-install");
            yield* fixture.waitForDedupe;
            yield* fixture.waitForCacheCleared;
            assert.deepEqual(yield* fixture.readLog, [`--dedupe-only ${wt}`]);
            assert.isFalse(yield* fixture.fileSystem.exists(marker));
          }),
      );

      it.effect("does not invoke git-worktree-add on macOS", () =>
        Effect.gen(function* () {
          const fixture = yield* setupFixture({ withTool: true, platform: "darwin" });
          yield* fixture.provide(
            fixture.driver.applyWorktreeCheckoutSettings({
              enabled: true,
              current: fixture.worktreesRoot,
            }),
          );

          const wt = yield* fixture.create("macos");
          assert.isTrue(yield* fixture.fileSystem.exists(fixture.path.join(wt, "README.md")));
          assert.deepEqual(yield* fixture.readLog, []);
        }),
      );
    });
  },
);
