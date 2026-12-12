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
import { forkUpdateStageOrder, forkUpdateStageWeights } from "./forkUpdateStatus.ts";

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
  readonly upstreamRebuildCommand?: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.writeFileString(
    input.path,
    `${JSON.stringify(
      {
        repoDir: input.repoDir,
        rebuildCommand: input.rebuildCommand ?? "true",
        upstreamRebuildCommand: input.upstreamRebuildCommand,
        builtSha: input.builtSha,
        branches: input.branches,
      },
      null,
      2,
    )}\n`,
  );
});

const writeUpdateStatus = Effect.fnUntraced(function* (input: {
  readonly path: string;
  readonly cancelToken?: string;
  readonly result: "running" | "succeeded" | "failed" | "cancelled";
  readonly pid?: number;
  readonly startedAt?: number;
  readonly finishedAt?: number | null;
  readonly error?: string | null;
  readonly detail?: string | null;
  readonly builtSha?: string | null;
  readonly stages?: ReadonlyArray<{
    readonly id: "merge" | "build" | "prepare" | "package" | "install" | "relaunch";
    readonly startedAt: number;
    readonly finishedAt: number | null;
  }>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.writeFileString(
    input.path,
    `${JSON.stringify({
      version: 1,
      runId: "test-run",
      cancelToken: input.cancelToken,
      pid: input.pid ?? process.pid,
      pgid: input.pid ?? process.pid,
      command: "update.sh --local --restart",
      logPath: "/tmp/fork-update.log",
      startedAt: input.startedAt ?? 0,
      finishedAt: input.finishedAt ?? null,
      result: input.result,
      error: input.error ?? null,
      detail: input.detail ?? null,
      builtSha: input.builtSha ?? null,
      stages: input.stages ?? [],
    })}\n`,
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

const makeRecordingSpawner = Effect.fnUntraced(function* (launcher?: string) {
  const native = yield* ChildProcessSpawner.ChildProcessSpawner;
  const launches: Array<ChildProcess.StandardCommand> = [];
  const bashCommands: Array<ChildProcess.StandardCommand> = [];
  const gitCommands: Array<ChildProcess.StandardCommand> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    if (command._tag === "StandardCommand" && command.command === launcher) {
      launches.push(command);
      return Effect.succeed(makeSuccessfulHandle());
    }
    if (command._tag === "StandardCommand" && command.command === "/bin/bash") {
      bashCommands.push(command);
      return Effect.succeed(makeSuccessfulHandle());
    }
    if (command._tag === "StandardCommand" && command.command === "git") {
      gitCommands.push(command);
    }
    return native.spawn(command);
  });
  return { launches, bashCommands, gitCommands, spawner };
});

describe("ForkUpdaterService", () => {
  it.effect(
    "prepares changed inputs once, exposes trusted progress, and only acts on the current run",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeGitRepoFixture();
        const fs = yield* FileSystem.FileSystem;
        const launcher = `${fixture.root}/with spaces/update.sh`;
        const path = `${fixture.root}/snapshot.json`;
        yield* fs.makeDirectory(`${fixture.root}/with spaces`);
        yield* fs.writeFileString(launcher, "");
        yield* fs.makeDirectory(`${fixture.root}/with spaces/logs`);
        yield* fs.writeFileString(
          fixture.configPath,
          JSON.stringify({
            repoDir: fixture.root,
            builtSha: fixture.initialSha,
            branches: { main: fixture.initialSha },
            rebuildCommand: `${launcher} --local --restart`,
          }),
        );
        yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
        yield* setEnvScoped("T3_FORK_UPDATE_STAGED", path);
        yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/legacy.json`);
        yield* writeUpdateStatus({ path: `${fixture.root}/legacy.json`, result: "failed" });
        const recording = yield* makeRecordingSpawner(launcher);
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
          assert.equal((yield* service.check()).phase, "idle");
          assert.lengthOf(recording.launches, 0);
          yield* fixture.git(["branch", "fork/z"]);
          yield* fixture.git(["branch", "fork/A"]);
          yield* service.check();
          yield* service.check();
          assert.lengthOf(recording.launches, 1);
          const first = recording.launches[0]!;
          assert.deepEqual(first.args, ["--prepare", "--local"]);
          assert.equal(first.options.detached, true);
          assert.equal(first.options.shell, false);
          const candidate = Buffer.from(
            yield* Effect.promise(() =>
              crypto.subtle.digest(
                "SHA-256",
                new TextEncoder().encode(
                  `main ${fixture.initialSha}\nfork/A ${fixture.initialSha}\nfork/z ${fixture.initialSha}\n`,
                ),
              ),
            ),
          ).toString("hex");
          assert.equal(first.options.env?.T3_FORK_EXPECTED_CANDIDATE, candidate);
          const runId = "run-1";
          const logPath = `${fixture.root}/with spaces/logs/${runId}.log`;
          const base = {
            runId,
            candidate,
            status: "preparing",
            stage: "build",
            startedAt: 1,
            stageStartedAt: 2,
            logPath,
          };
          const snapshot = (fields: Record<string, unknown>) =>
            fs.writeFileString(path, JSON.stringify({ ...base, ...fields }));
          yield* fs.writeFileString(logPath, "not-in-tail" + "x".repeat(10_000) + "end");
          yield* snapshot({});
          const progress = yield* service.check();
          assert.equal(progress.repoDir, fixture.root);
          assert.equal(progress.staged?.logTail?.length, 8192);
          assert.isTrue(progress.staged?.logTail?.endsWith("end"));
          yield* snapshot({
            status: "failed",
            logPath: `${fixture.root}/file.txt`,
            logTail: "forged tail",
          });
          const failed = yield* service.check();
          assert.equal(failed.staged?.status, "failed");
          assert.isUndefined(failed.staged?.logTail);
          yield* Effect.flip(service.restart({ stagedAction: "retry", runId: "previous" }));
          yield* Effect.flip(service.restart({ stagedAction: "install", runId }));
          yield* Effect.flip(service.restart());
          assert.lengthOf(recording.launches, 1);
          yield* service.restart({ stagedAction: "retry", runId });
          yield* service.restart({ stagedAction: "retry", runId });
          assert.lengthOf(recording.launches, 2);
          assert.deepEqual(recording.launches.at(-1)?.args, ["--prepare", "--local", "--retry"]);
          assert.equal(recording.launches.at(-1)?.options.env?.T3_FORK_RETRY_RUN_ID, runId);
          yield* snapshot({ status: "ready" });
          yield* fs.remove(logPath);
          yield* fs.symlink(`${fixture.root}/file.txt`, logPath);
          assert.isUndefined((yield* service.check()).staged?.logTail);
          yield* fs.remove(logPath);
          yield* fs.rename(`${fixture.root}/with spaces/logs`, `${fixture.root}/other`);
          yield* fs.symlink(`${fixture.root}/other`, `${fixture.root}/with spaces/logs`);
          yield* fs.writeFileString(`${fixture.root}/other/${runId}.log`, "outside");
          assert.isUndefined((yield* service.check()).staged?.logTail);
          yield* service.restart({ stagedAction: "install", runId });
          assert.deepEqual(recording.launches.at(-1)?.args, ["--install-staged", runId]);
          for (const attempt of ["first", "second"]) {
            yield* snapshot({
              status: "ready",
              error: "Destination unavailable",
              installAttemptId: attempt,
            });
            const beforeRetry = recording.launches.length;
            yield* service.restart({ stagedAction: "install", runId });
            yield* service.restart({ stagedAction: "install", runId });
            assert.lengthOf(recording.launches, beforeRetry + 1);
          }
          yield* fixture.git(["branch", "-D", "fork/A"]);
          yield* Effect.flip(service.restart({ stagedAction: "install", runId }));
          const changed = yield* service.check();
          assert.isUndefined(changed.staged);
          assert.deepEqual(recording.launches.at(-1)?.args, ["--prepare", "--local"]);
          assert.notEqual(
            recording.launches.at(-1)?.options.env?.T3_FORK_EXPECTED_CANDIDATE,
            candidate,
          );
          const count = recording.launches.length;
          yield* snapshot({ status: "failed", stage: "fetch", candidate: "0".repeat(64) });
          assert.equal((yield* service.check()).staged?.runId, runId);
          yield* service.check();
          assert.lengthOf(recording.launches, count);
          yield* snapshot({ status: "ready", runId: "../../elsewhere" });
          assert.equal((yield* service.check()).phase, "error");
          yield* service.restart({ stagedAction: "install", runId: "../../elsewhere" });
          assert.lengthOf(recording.launches, count);
          // A legacy installation may have superseded this run's installed snapshot.
          yield* fixture.git(["branch", "fork/A"]);
          yield* snapshot({ status: "installed" });
          yield* service.check();
          assert.lengthOf(recording.launches, count + 1);
          assert.deepEqual(recording.launches.at(-1)?.args, ["--prepare", "--local"]);
          for (const status of ["preparing", "installing"]) {
            yield* snapshot({ status });
            const before = recording.launches.length;
            yield* service.check();
            assert.lengthOf(recording.launches, before);
            yield* TestClock.adjust("5 minutes");
            yield* service.check();
            yield* service.check();
            assert.lengthOf(recording.launches, before + 1);
            assert.deepEqual(recording.launches.at(-1)?.args, ["--prepare", "--local"]);
          }
          assert.lengthOf(recording.bashCommands, 0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("publishes externally staged progress on scheduler ticks without a client check", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      const fs = yield* FileSystem.FileSystem;
      const path = `${fixture.root}/snapshot.json`;
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_UPDATE_STAGED", path);
      yield* fs.writeFileString(
        fixture.configPath,
        JSON.stringify({
          repoDir: fixture.root,
          builtSha: fixture.initialSha,
          branches: { main: fixture.initialSha },
          rebuildCommand: "never",
          stagedUpdaterPath: `${fixture.root}/unused`,
        }),
      );
      const state = {
        runId: "scheduled",
        candidate: "0".repeat(64),
        status: "failed",
        stage: "fetch",
        startedAt: 1,
        stageStartedAt: 1,
        logPath: "/not/read",
        error: "upstream unavailable",
      };
      yield* fs.writeFileString(path, JSON.stringify(state));
      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const first = yield* service.subscribe().pipe(
          Stream.filter((s) => s.staged?.runId === "scheduled"),
          Stream.take(1),
          Stream.runCollect,
        );
        assert.equal(first[0]?.staged?.error, "upstream unavailable");
        yield* fs.writeFileString(path, JSON.stringify({ ...state, error: "network changed" }));
        yield* TestClock.adjust("5 seconds");
        const next = yield* service.subscribe().pipe(
          Stream.filter((s) => s.staged?.error === "network changed"),
          Stream.take(1),
          Stream.runCollect,
        );
        assert.equal(next[0]?.staged?.runId, "scheduled");
      }).pipe(Effect.provide(ForkUpdaterService.layer.pipe(Layer.provide(Scheduler.layer))));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("transitions from ready to rebuilding on restart when preview override is set", () =>
    Effect.gen(function* () {
      const previous = setEnv("T3_FORK_UPDATE_PREVIEW", "ready");
      const previousConfig = setEnv(
        "T3_FORK_UPDATER_CONFIG",
        "/tmp/t3-fork-updater-test-missing.json",
      );
      const previousStatus = setEnv(
        "T3_FORK_UPDATE_STATUS",
        "/tmp/t3-fork-update-status-test-missing.json",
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
        restoreEnv("T3_FORK_UPDATE_STATUS", previousStatus);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses branch tips from the installed-app config when nothing moved", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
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
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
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
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);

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
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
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

  it.effect("keeps upstream-only commits ready across repeated checks after cancellation", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
      yield* writeConfig({
        path: fixture.configPath,
        repoDir: fixture.root,
        builtSha: fixture.initialSha,
        branches: { main: fixture.initialSha },
      });
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fixture.git(["checkout", "-q", "-b", "upstream-work", fixture.initialSha]);
      yield* fileSystem.writeFileString(`${fixture.root}/upstream.txt`, "one\n");
      yield* fixture.git(["add", "upstream.txt"]);
      yield* fixture.git(["commit", "-q", "-m", "upstream one"]);
      yield* fileSystem.writeFileString(`${fixture.root}/upstream.txt`, "two\n");
      yield* fixture.git(["add", "upstream.txt"]);
      yield* fixture.git(["commit", "-q", "-m", "upstream two"]);
      const upstreamSha = yield* fixture.git(["rev-parse", "HEAD"]);
      yield* fixture.git(["update-ref", "refs/remotes/upstream/main", upstreamSha]);
      yield* fixture.git(["checkout", "-q", "main"]);

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const state = yield* service.check();
        assert.equal(state.phase, "ready");
        assert.equal(state.aheadCount, 0);
        assert.equal(state.upstreamCount, 2);

        const path = `${fixture.root}/status.json`;
        yield* writeUpdateStatus({ path, result: "running" });
        assert.equal((yield* service.check()).phase, "rebuilding");
        yield* fixture.git(["merge", "--ff-only", upstreamSha]);
        yield* writeUpdateStatus({ path, result: "cancelled" });
        assert.equal((yield* service.check()).phase, "ready");
        const repeated = yield* service.check();
        assert.equal(repeated.upstreamCount, 2);
        assert.equal(repeated.aheadCount, 0);
        assert.equal(repeated.phase, "ready");
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("launches the upstream rebuild command when fetchUpstream is requested", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
      const rebuildCommand = "touch /tmp/fork-updater-normal";
      const upstreamRebuildCommand = "touch /tmp/fork-updater-upstream";
      yield* writeConfig({
        path: fixture.configPath,
        repoDir: fixture.root,
        builtSha: fixture.initialSha,
        branches: { main: fixture.initialSha },
        rebuildCommand,
        upstreamRebuildCommand,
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
        const restarting = yield* service.restart({ fetchUpstream: true });
        assert.equal(restarting.phase, "rebuilding");
      }).pipe(Effect.provide(layer));

      assert.equal(recording.bashCommands.length, 1);
      assert.equal(recording.bashCommands[0]?.args.at(-1), upstreamRebuildCommand);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("errors when fetchUpstream has no configured upstream rebuild command", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
      yield* writeConfig({
        path: fixture.configPath,
        repoDir: fixture.root,
        builtSha: fixture.initialSha,
        branches: { main: fixture.initialSha },
      });

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const state = yield* service.restart({ fetchUpstream: true });
        assert.equal(state.phase, "error");
        assert.equal(state.error, "Fork rebuild with upstream isn't configured");
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fetches upstream at most once every thirty minutes", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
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
      const fetchCount = () =>
        recording.gitCommands.filter((command) => command.args[0] === "fetch").length;

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        yield* service.check();
        assert.equal(fetchCount(), 1);
        yield* TestClock.adjust("29 minutes");
        yield* service.check();
        assert.equal(fetchCount(), 1);
        yield* TestClock.adjust("1 minutes");
        yield* service.check();
        assert.equal(fetchCount(), 2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports running update progress and caps overdue stage progress", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", `${fixture.root}/missing-config.json`);
      yield* setEnvScoped("T3_FORK_REPO_DIR", `${fixture.root}/not-a-repo`);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
      yield* writeUpdateStatus({
        path: `${fixture.root}/status.json`,
        result: "running",
        stages: [
          { id: "merge", startedAt: 0, finishedAt: 0 },
          { id: "build", startedAt: 0, finishedAt: 0 },
          { id: "prepare", startedAt: 0, finishedAt: 0 },
          { id: "package", startedAt: 0, finishedAt: null },
        ],
      });

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        yield* TestClock.adjust("10 seconds");
        const state = yield* service.check();
        assert.equal(state.phase, "rebuilding");
        assert.equal(state.progress?.stage, "package");
        assert.equal(state.progress?.stageIndex, 3);
        assert.equal(state.progress?.stageCount, forkUpdateStageOrder.length);
        const packageIndex = forkUpdateStageOrder.indexOf("package");
        const packageBefore = forkUpdateStageOrder
          .slice(0, packageIndex)
          .reduce((total, stage) => total + forkUpdateStageWeights[stage], 0);
        const totalWeight = Object.values(forkUpdateStageWeights).reduce(
          (total, weight) => total + weight,
          0,
        );
        assert.equal(state.progress?.fraction, (packageBefore + 10) / totalWeight);

        yield* TestClock.adjust("90 seconds");
        const capped = yield* service.check();
        assert.equal(
          capped.progress?.fraction,
          (packageBefore + forkUpdateStageWeights.package * 0.95) / totalWeight,
        );
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("only claims the current run's open cancellation gate before install", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* makeGitRepoFixture();
      const path = `${fixture.root}/status.json`;
      const cancelToken = "22222222-2222-4222-8222-222222222222";
      const gate = `${path}.cancel-${cancelToken}`;
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", path);
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", `${fixture.root}/missing`);
      yield* setEnvScoped("T3_FORK_REPO_DIR", fixture.root);
      const running = { path, cancelToken, result: "running" as const };
      yield* writeUpdateStatus({
        ...running,
        stages: [{ id: "package", startedAt: 0, finishedAt: null }],
      });
      yield* fs.writeFileString(`${gate}.open`, "");
      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const state = yield* service.check();
        assert.equal(state.progress?.cancellableRunId, cancelToken);
        yield* service.cancel("stale-run");
        assert.isTrue(yield* fs.exists(`${gate}.open`));
        yield* service.cancel(cancelToken);
        assert.isTrue(yield* fs.exists(`${gate}.requested`));
        assert.isFalse(yield* fs.exists(`${gate}.open`));
        yield* fs.remove(`${gate}.requested`);
        // Install claimed the gate before its status publication reached the server.
        yield* service.cancel(cancelToken);
        assert.isFalse(yield* fs.exists(`${gate}.requested`));
        yield* writeUpdateStatus({
          ...running,
          stages: [{ id: "install", startedAt: 1, finishedAt: null }],
        });
        const installing = yield* service.cancel(cancelToken);
        assert.equal(installing.progress?.stage, "install");
        assert.isUndefined(installing.progress?.cancellableRunId);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "publishes ready promptly when native cancellation completes without a client check",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeGitRepoFixture();
        const path = `${fixture.root}/status.json`;
        yield* setEnvScoped("T3_FORK_UPDATE_STATUS", path);
        yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", `${fixture.root}/missing`);
        yield* setEnvScoped("T3_FORK_REPO_DIR", fixture.root);
        yield* writeUpdateStatus({ path, result: "running" });
        yield* Effect.gen(function* () {
          const service = yield* ForkUpdaterService.ForkUpdaterService;
          assert.equal((yield* service.check()).phase, "rebuilding");
          yield* writeUpdateStatus({ path, result: "cancelled" });
          yield* TestClock.adjust("1 second");
          const state = yield* service.subscribe().pipe(
            Stream.filter((s) => s.phase !== "rebuilding"),
            Stream.take(1),
            Stream.runCollect,
          );
          assert.equal(state[0]?.phase, "ready");
          assert.isNull(state[0]?.progress);
        }).pipe(Effect.provide(serviceLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports an error when the running update process is dead", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", `${fixture.root}/missing-config.json`);
      yield* setEnvScoped("T3_FORK_REPO_DIR", `${fixture.root}/not-a-repo`);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
      yield* writeUpdateStatus({
        path: `${fixture.root}/status.json`,
        result: "running",
        pid: 999999,
        stages: [{ id: "build", startedAt: 0, finishedAt: null }],
      });

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const state = yield* service.check();
        assert.equal(state.phase, "error");
        assert.equal(state.error, "Update stopped unexpectedly");
        assert.equal(state.progress, null);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("shows the failure detail from the update status", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", `${fixture.root}/missing-config.json`);
      yield* setEnvScoped("T3_FORK_REPO_DIR", `${fixture.root}/not-a-repo`);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
      yield* writeUpdateStatus({
        path: `${fixture.root}/status.json`,
        result: "failed",
        error: "desktop build failed",
        detail: "apps/web: Type error in ChatView.tsx:412",
        finishedAt: 1,
        stages: [{ id: "build", startedAt: 0, finishedAt: 1 }],
      });

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const state = yield* service.check();
        assert.equal(state.phase, "error");
        assert.equal(state.error, "apps/web: Type error in ChatView.tsx:412");
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("returns to the config state when an observed running update succeeds", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
      yield* writeConfig({
        path: fixture.configPath,
        repoDir: fixture.root,
        builtSha: fixture.initialSha,
        branches: { main: fixture.initialSha },
      });
      yield* writeUpdateStatus({
        path: `${fixture.root}/status.json`,
        result: "running",
        stages: [{ id: "merge", startedAt: 0, finishedAt: null }],
      });

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const running = yield* service.check();
        assert.equal(running.phase, "rebuilding");
        yield* writeUpdateStatus({
          path: `${fixture.root}/status.json`,
          result: "succeeded",
          finishedAt: 1,
          builtSha: fixture.initialSha,
          stages: [{ id: "merge", startedAt: 0, finishedAt: 1 }],
        });
        const finished = yield* service.check();
        assert.equal(finished.phase, "idle");
        assert.equal(finished.progress, null);
        assert.equal(finished.runningSha, fixture.initialSha);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores a succeeded status and falls back to the config state", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
      yield* writeConfig({
        path: fixture.configPath,
        repoDir: fixture.root,
        builtSha: fixture.initialSha,
        branches: { main: fixture.initialSha },
      });
      yield* writeUpdateStatus({
        path: `${fixture.root}/status.json`,
        result: "succeeded",
        finishedAt: 1,
        builtSha: fixture.initialSha,
        stages: [{ id: "merge", startedAt: 0, finishedAt: 1 }],
      });

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const state = yield* service.check();
        assert.equal(state.phase, "idle");
        assert.equal(state.runningSha, fixture.initialSha);
        assert.equal(state.progress, null);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores invalid update status JSON", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      const fileSystem = yield* FileSystem.FileSystem;
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", `${fixture.root}/missing-config.json`);
      yield* setEnvScoped("T3_FORK_REPO_DIR", `${fixture.root}/not-a-repo`);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
      yield* fileSystem.writeFileString(`${fixture.root}/status.json`, "not json\n");

      yield* Effect.gen(function* () {
        const service = yield* ForkUpdaterService.ForkUpdaterService;
        const state = yield* service.check();
        assert.equal(state.enabled, false);
        assert.equal(state.phase, "idle");
        assert.equal(state.progress, null);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores an old failed status while a restarted update is starting", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
      yield* writeConfig({
        path: fixture.configPath,
        repoDir: fixture.root,
        builtSha: fixture.initialSha,
        branches: { main: fixture.initialSha },
      });
      yield* writeUpdateStatus({
        path: `${fixture.root}/status.json`,
        result: "failed",
        pid: 999999,
        startedAt: -100,
        finishedAt: -99,
        error: "desktop build failed",
        detail: "old failure detail",
        stages: [{ id: "build", startedAt: -100, finishedAt: -99 }],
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
        const failed = yield* service.check();
        assert.equal(failed.phase, "error");
        assert.equal(failed.error, "old failure detail");

        yield* service.restart();
        const starting = yield* service.check();
        assert.equal(starting.phase, "rebuilding");
        assert.equal(starting.error, null);

        yield* writeUpdateStatus({
          path: `${fixture.root}/status.json`,
          result: "running",
          startedAt: 0,
          stages: [{ id: "merge", startedAt: 0, finishedAt: null }],
        });
        yield* TestClock.adjust("4 seconds");
        const running = yield* service.check();
        assert.equal(running.phase, "rebuilding");
        assert.equal(running.progress?.stage, "merge");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores an old dead running status while a restarted update is starting", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
      yield* writeConfig({
        path: fixture.configPath,
        repoDir: fixture.root,
        builtSha: fixture.initialSha,
        branches: { main: fixture.initialSha },
      });
      yield* writeUpdateStatus({
        path: `${fixture.root}/status.json`,
        result: "running",
        pid: 999999,
        startedAt: -100,
        stages: [{ id: "build", startedAt: -100, finishedAt: null }],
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
        const failed = yield* service.check();
        assert.equal(failed.phase, "error");
        assert.equal(failed.error, "Update stopped unexpectedly");

        yield* service.restart();
        const starting = yield* service.check();
        assert.equal(starting.phase, "rebuilding");
        assert.equal(starting.error, null);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("errors when no status appears within sixty seconds of restart", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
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
        yield* service.restart();
        yield* TestClock.adjust("61 seconds");
        const state = yield* service.check();
        assert.equal(state.phase, "error");
        assert.equal(
          state.error,
          "Fork rebuild failed to start; check ~/dev/t3code-fork-update/logs",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not error when status appears within sixty seconds of restart", () =>
    Effect.gen(function* () {
      const fixture = yield* makeGitRepoFixture();
      yield* setEnvScoped("T3_FORK_UPDATER_CONFIG", fixture.configPath);
      yield* setEnvScoped("T3_FORK_REPO_DIR", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_PREVIEW", undefined);
      yield* setEnvScoped("T3_FORK_UPDATE_STATUS", `${fixture.root}/status.json`);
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
        yield* service.restart();
        yield* writeUpdateStatus({
          path: `${fixture.root}/status.json`,
          result: "running",
          stages: [{ id: "merge", startedAt: 0, finishedAt: null }],
        });
        yield* TestClock.adjust("10 seconds");
        const state = yield* service.check();
        assert.equal(state.phase, "rebuilding");
        assert.equal(state.progress?.stage, "merge");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
