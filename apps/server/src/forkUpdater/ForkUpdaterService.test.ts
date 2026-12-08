import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ForkUpdaterService from "./ForkUpdaterService.ts";

function setEnv(key: string, value: string | undefined): string | undefined {
  const previous = process.env[key];
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
  return previous;
}

function restoreEnv(key: string, value: string | undefined): void {
  setEnv(key, value);
}

const setEnvScoped = Effect.fnUntraced(function* (key: string, value: string | undefined) {
  const previous = setEnv(key, value);
  yield* Effect.addFinalizer(() => Effect.sync(() => restoreEnv(key, previous)));
});

const schedulerLayer = Layer.mock(Scheduler.Scheduler)({
  register: () => Effect.void,
});

const serviceLayer = ForkUpdaterService.layer.pipe(Layer.provide(schedulerLayer));

const makeGitRepoFixture = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const tempRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fork-updater-" });
  const root = yield* fileSystem.realPath(tempRoot);
  const git = (args: ReadonlyArray<string>, cwd = root) =>
    spawner.string(ChildProcess.make("git", [...args], { cwd })).pipe(
      Effect.map((output) => output.trim()),
      Effect.orDie,
    );

  yield* git(["init", "-q", "-b", "main"], root);
  yield* git(["config", "user.email", "fork-updater@example.com"]);
  yield* git(["config", "user.name", "Fork Updater Test"]);
  yield* fileSystem.writeFileString(`${root}/file.txt`, "initial\n");
  yield* git(["add", "file.txt"]);
  yield* git(["commit", "-q", "-m", "initial"]);
  const initialSha = yield* git(["rev-parse", "HEAD"]);
  yield* git(["branch", "fork/live"]);
  yield* git(["branch", "feature-a"]);

  return {
    root,
    initialSha,
    configPath: `${root}/fork-updater.json`,
    git,
  };
});

const writeConfig = Effect.fnUntraced(function* (input: {
  readonly path: string;
  readonly repoDir: string;
  readonly builtSha: string;
  readonly branches: Record<string, string>;
  readonly rebuildCommand?: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.writeFileString(
    input.path,
    `${JSON.stringify(
      {
        repoDir: input.repoDir,
        rebuildCommand: input.rebuildCommand ?? "true",
        builtSha: input.builtSha,
        branches: input.branches,
      },
      null,
      2,
    )}\n`,
  );
});

function makeSuccessfulHandle() {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.sync(() => Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const makeRecordingSpawner = Effect.fnUntraced(function* () {
  const native = yield* ChildProcessSpawner.ChildProcessSpawner;
  const bashCommands: Array<ChildProcess.StandardCommand> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    if (command._tag === "StandardCommand" && command.command === "/bin/bash") {
      bashCommands.push(command);
      return Effect.succeed(makeSuccessfulHandle());
    }
    return native.spawn(command);
  });
  return { bashCommands, spawner };
});

describe("ForkUpdaterService", () => {
  it.effect("transitions from ready to rebuilding on restart when preview override is set", () =>
    Effect.gen(function* () {
      const previous = setEnv("T3_FORK_UPDATE_PREVIEW", "ready");
      const previousConfig = setEnv(
        "T3_FORK_UPDATER_CONFIG",
        "/tmp/t3-fork-updater-test-missing.json",
      );
      try {
        yield* Effect.gen(function* () {
          const service = yield* ForkUpdaterService.ForkUpdaterService;
          const checked = yield* service.check();
          assert.equal(checked.enabled, true);
          assert.equal(checked.phase, "ready");
          assert.equal(checked.aheadCount, 2);

          const restarting = yield* service.restart();
          assert.equal(restarting.phase, "rebuilding");
        }).pipe(Effect.provide(serviceLayer));
      } finally {
        restoreEnv("T3_FORK_UPDATE_PREVIEW", previous);
        restoreEnv("T3_FORK_UPDATER_CONFIG", previousConfig);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses branch tips from the installed-app config when nothing moved", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* writeConfig({
        path: fixture.configPath,
        repoDir: fixture.root,
        builtSha: fixture.initialSha,
        branches: {
          main: fixture.initialSha,
          "feature-a": fixture.initialSha,
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const state = yield* service.check();
        assert.equal(state.enabled, true);
        assert.equal(state.phase, "idle");
        assert.equal(state.aheadCount, 0);
        assert.equal(state.branch, "fork/live");
        assert.equal(state.runningSha, fixture.initialSha);
        assert.equal(state.headSha, fixture.initialSha);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("counts new commits across configured branches", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* writeConfig({
        path: fixture.configPath,
        repoDir: fixture.root,
        builtSha: fixture.initialSha,
        branches: {
          main: fixture.initialSha,
          "feature-a": fixture.initialSha,
        },
      });
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fixture.git(["checkout", "-q", "feature-a"]);
      yield* fileSystem.writeFileString(`${fixture.root}/feature.txt`, "one\n");
      yield* fixture.git(["add", "feature.txt"]);
      yield* fixture.git(["commit", "-q", "-m", "feature one"]);
      yield* fileSystem.writeFileString(`${fixture.root}/feature.txt`, "two\n");
      yield* fixture.git(["add", "feature.txt"]);
      yield* fixture.git(["commit", "-q", "-m", "feature two"]);

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const state = yield* service.check();
        assert.equal(state.enabled, true);
        assert.equal(state.phase, "ready");
        assert.equal(state.aheadCount, 2);
        assert.equal(state.runningSha, fixture.initialSha);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back to the existing behavior when the config is invalid", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(fixture.configPath, "not json\n");
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", fixture.root);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const state = yield* service.check();
        assert.equal(state.enabled, true);
        assert.equal(state.phase, "idle");
        assert.equal(state.branch, "main");
        assert.equal(state.runningSha, fixture.initialSha);
        assert.equal(state.headSha, fixture.initialSha);
        assert.equal(state.aheadCount, 0);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("launches the configured rebuild command through the detached shell", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      const rebuildCommand = "touch /tmp/fork-updater-ran";
      yield* writeConfig({
        path: fixture.configPath,
        repoDir: fixture.root,
        builtSha: fixture.initialSha,
        branches: { main: fixture.initialSha },
        rebuildCommand,
      });
      const recording = yield* makeRecordingSpawner();
      const layer = ForkUpdaterService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            schedulerLayer,
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, recording.spawner),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const restarting = yield* service.restart();
        assert.equal(restarting.phase, "rebuilding");
      }).pipe(Effect.provide(layer));

      assert.equal(recording.bashCommands.length, 1);
      const command = recording.bashCommands[0];
      assert.equal(command?.command, "/bin/bash");
      assert.deepEqual(command?.args, [
        "-c",
        'set -m; nohup /bin/zsh -lc "$1" </dev/null >/dev/null 2>&1 & disown',
        "fork-updater",
        rebuildCommand,
      ]);
      assert.equal(command?.options.cwd, fixture.root);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports an error when a detached rebuild is older than twenty minutes", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* writeConfig({
        path: fixture.configPath,
        repoDir: fixture.root,
        builtSha: fixture.initialSha,
        branches: { main: fixture.initialSha },
      });
      const recording = yield* makeRecordingSpawner();
      const layer = ForkUpdaterService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            schedulerLayer,
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, recording.spawner),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const restarting = yield* service.restart();
        assert.equal(restarting.phase, "rebuilding");
        yield* TestClock.adjust("21 minutes");
        const state = yield* service.check();
        assert.equal(state.phase, "error");
        assert.equal(
          state.error,
          "Fork rebuild did not finish; check ~/dev/t3code-fork-update/logs",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
