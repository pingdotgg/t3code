import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ThreadId,
  type CiPipeline,
  type CiActivity,
  SourceControlProviderKind,
  SourceControlProviderError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Sink from "effect/Sink";
import {
  fakeSourceControlProvider,
  fakeDiscovery,
} from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as Providers from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ServerConfig from "../config.ts";
import * as Process from "../vcs/VcsProcess.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import * as Monitor from "./CiMonitor.ts";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ci-test-" });
  yield* fs.makeDirectory(`${cwd}/.t3code`);
  yield* fs.makeDirectory(`${cwd}/.git`);
  yield* fs.writeFileString(
    `${cwd}/.t3code/ci.json`,
    '{"recovery":{"repair":{"jobs":["test"],"match":["classify"],"action":{"type":"retry-job"},"maxAttempts":1}}}',
  );
  let pipeline: CiPipeline | null = {
    id: "12",
    sha: "merge-sha",
    status: "failed",
    url: "https://git.example/pipelines/12",
    jobs: [{ id: "34", name: "test", status: "failed", url: null, allowFailure: false }],
  };
  let current = true;
  let expectation: CiActivity["expectation"];
  let match = 0;
  let posts = 0;
  let reads = 0;
  let readGate: { started: Deferred.Deferred<void>; release: Deferred.Deferred<void> } | undefined;
  const commands: string[][] = [];
  let ambiguousPost = false;
  let localPushes = "";
  const api = {
    expectation: () =>
      Effect.succeed(
        expectation ?? { state: "unknown" as const, reason: "No prediction available." },
      ),
    read: () =>
      Effect.sync(() => {
        reads++;
        return { current, pipeline };
      }).pipe(
        Effect.tap(() =>
          readGate
            ? Deferred.succeed(readGate.started, undefined).pipe(
                Effect.andThen(Deferred.await(readGate.release)),
              )
            : Effect.void,
        ),
      ),
    trace: () => Effect.succeed("test failed"),
    run: () =>
      Effect.gen(function* () {
        posts++;
        if (ambiguousPost)
          return yield* new SourceControlProviderError({
            provider: SourceControlProviderKind.make("gitlab"),
            cwd,
            operation: "ci",
            detail: "Response lost",
          });
      }),
  };
  const provider = fakeSourceControlProvider("gitlab", { ci: api });
  let detected = true;
  const output = (args: ReadonlyArray<string>) => {
    const words = [...args];
    while (words[0] === "-c" || words[0] === "-C") words.splice(0, 2);
    commands.push(words);
    if (words[0] === "reflog") return localPushes;
    if (words[0] === "for-each-ref")
      return "local\0origin\0refs/heads/published\0origin\0refs/heads/published\n";
    if (words[0] === "config") return words.at(-1) === "branch.feature.pushRemote" ? "fork\n" : "";
    if (words[0] === "remote") {
      if (words[1] === "get-url") return "git@gitlab.example:acme/app.git";
      if (words[1] === "-v")
        return detected
          ? "origin\tgit@gitlab.example:acme/app.git (fetch)\norigin\tgit@gitlab.example:acme/app.git (push)\n"
          : "";
      return "origin\nfork\n";
    }
    if (words.includes("--is-inside-work-tree")) return `true\n${cwd}\n${cwd}/.git\n`;
    if (words.includes("--git-common-dir")) return `${cwd}/.git`;
    if (words.includes("--symbolic-full-name")) return "refs/remotes/origin/feature\n";
    return "a".repeat(40);
  };
  const spawner = ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected piped command");
    const git = command.command === "git" || command.command.endsWith("/git");
    const code = ChildProcessSpawner.ExitCode(git ? 0 : match);
    const stdout = git ? output(command.args.map(String)) : "";
    const stderr = !git && match === 2 ? "classifier broke" : "";
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(stdout)),
        stderr: Stream.encodeText(Stream.make(stderr)),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  const processLayer = Process.layer.pipe(
    Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
  );
  const registryLayer = Layer.effect(
    Providers.SourceControlProviderRegistry,
    Providers.makeWithProviders([
      { kind: provider.kind, provider, discovery: fakeDiscovery("gitlab") },
    ]),
  ).pipe(
    Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(processLayer))),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(TestSourceControlHost.layer()),
  );
  const make = Monitor.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        registryLayer,
        processLayer,
        Git.layer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        ),
      ).pipe(Layer.provideMerge(ServerConfig.layerTest(cwd, cwd)), Layer.provide(NodeCrypto.layer)),
    ),
  );
  const input = {
    cwd,
    host: "gitlab.example",
    repository: "acme/app",
    branch: "feature",
    sha: "a".repeat(40),
    threadId: ThreadId.make("originating-thread"),
  };
  const snapshots = (service: Monitor.CiMonitor["Service"]) =>
    Stream.runHead(service.subscribe).pipe(Effect.map(Option.getOrThrow));
  return {
    cwd,
    fs,
    make,
    input,
    snapshots,
    setUnknownProvider: () => {
      detected = false;
    },
    restoreProvider: () => {
      detected = true;
    },
    pipeline: () => pipeline,
    setPipeline: (value: CiPipeline | null) => {
      pipeline = value;
    },
    setExpectation: (value: NonNullable<CiActivity["expectation"]>) => {
      expectation = value;
    },
    setCurrent: (value: boolean) => {
      current = value;
    },
    setMatch: (value: number) => {
      match = value;
    },
    posts: () => posts,
    reads: () => reads,
    setReadGate: (gate: NonNullable<typeof readGate>) => {
      readGate = gate;
    },
    commands,
    setLocalPushes: (value: string) => {
      localPushes = value;
    },
    loseResponse: () => {
      ambiguousPost = true;
    },
  };
});
it.layer(NodeServices.layer)("background CI", (it) => {
  it.effect(
    "finishes absent pipelines without a failure wake and can discover late CI on refresh",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.fs.writeFileString(
          `${f.cwd}/.t3code/ci.json`,
          '{"onUnresolvedFailure":{"action":"resume-originating-thread","instructions":"Diagnose"}}',
        );
        const pipeline = f.pipeline()!;
        f.setPipeline(null);
        const notifications: string[] = [];
        const wake = (activity: CiActivity) =>
          Effect.sync(() => {
            notifications.push(activity.sha);
            return true;
          });
        const service = yield* f.make;
        yield* service.register(f.input);
        yield* service.start(wake);
        yield* service.sweep;
        expect((yield* f.snapshots(service))[0]?.state).toBe("waiting");
        yield* TestClock.adjust("119 seconds");
        yield* service.sweep;
        expect((yield* f.snapshots(service))[0]?.state).toBe("waiting");
        yield* TestClock.adjust("1 second");
        yield* service.sweep;
        expect((yield* f.snapshots(service))[0]).toMatchObject({
          state: "skipped",
          label: "No pipeline found for this push",
          pipeline: null,
        });
        const reads = f.reads();
        yield* service.sweep;
        expect(f.reads()).toBe(reads);
        const restarted = yield* f.make;
        yield* restarted.start(wake);
        yield* restarted.sweep;
        expect((yield* f.snapshots(restarted))[0]?.state).toBe("skipped");
        expect(notifications).toEqual([]);
        f.setPipeline({
          ...pipeline,
          status: "running",
          jobs: [{ ...pipeline.jobs[0]!, status: "running" }],
        });
        yield* restarted.refresh;
        yield* TestClock.adjust("2 minutes");
        yield* restarted.sweep;
        expect((yield* f.snapshots(restarted))[0]?.state).toBe("running");
        f.setPipeline(null);
        yield* restarted.sweep;
        expect((yield* f.snapshots(restarted))[0]?.state).toBe("running");
        expect(notifications).toEqual([]);
        f.setPipeline(pipeline);
        yield* restarted.sweep;
        expect(notifications).toEqual([f.input.sha]);
        expect(f.posts()).toBe(0);
        f.setPipeline(null);
        f.setExpectation({ state: "not-expected", reason: "CI rules exclude this branch." });
        yield* restarted.register({ ...f.input, branch: "docs-only" });
        yield* restarted.sweep;
        expect(
          (yield* f.snapshots(restarted)).find((item) => item.branch === "docs-only"),
        ).toMatchObject({
          state: "skipped",
          label: "CI rules exclude this branch.",
          expectation: { state: "not-expected", reason: "CI rules exclude this branch." },
        });
        expect(notifications).toEqual([f.input.sha]);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps a confirmed CI provider across detection changes and restarts", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const service = yield* f.make;
      f.setPipeline({ ...f.pipeline()!, status: "running" });
      yield* service.register(f.input);
      yield* service.sweep;
      expect(f.reads()).toBe(1);
      f.setUnknownProvider();
      const restarted = yield* f.make;
      yield* restarted.sweep;
      expect((yield* f.snapshots(restarted))[0]).toMatchObject({
        state: "running",
        label: "Pipeline running",
      });
      expect(f.reads()).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("retries unresolved provider detection instead of declaring CI unsupported", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const service = yield* f.make;
      yield* service.register(f.input);
      f.setUnknownProvider();
      yield* service.sweep;
      expect((yield* f.snapshots(service))[0]).toMatchObject({
        state: "waiting",
        label: "CI unavailable; retrying (1/3)",
      });
      expect(f.posts()).toBe(0);
      f.restoreProvider();
      yield* TestClock.adjust("5 seconds");
      f.setPipeline({ ...f.pipeline()!, status: "running" });
      yield* service.sweep;
      expect((yield* f.snapshots(service))[0]?.state).toBe("running");
    }).pipe(Effect.scoped),
  );

  it.effect("does not repair cancelled, skipped, or manually gated pipelines", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const service = yield* f.make;
      for (const [status, state] of [
        ["canceled", "cancelled"],
        ["skipped", "skipped"],
        ["manual", "waiting"],
      ] as const) {
        yield* service.register({ ...f.input, branch: status });
        f.setPipeline({ ...f.pipeline()!, status });
        yield* service.sweep;
        expect((yield* f.snapshots(service)).find((item) => item.branch === status)?.state).toBe(
          state,
        );
      }
      expect(f.posts()).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "dismisses finished activities persistently without removing running work or retry budgets",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const service = yield* f.make;
        yield* service.register(f.input);
        const id = (yield* f.snapshots(service))[0]!.id;
        const error = yield* service.dismiss(id).pipe(Effect.flip);
        expect(error.detail).toBe("Running CI activities cannot be dismissed.");
        yield* service.sweep;
        expect(f.posts()).toBe(1);
        f.setMatch(1);
        yield* service.sweep;
        expect((yield* f.snapshots(service))[0]?.state).toBe("failed");
        yield* service.register({ ...f.input, branch: "still-running" });
        yield* service.dismiss(id);
        yield* service.dismiss(id);
        expect((yield* f.snapshots(service)).map((item) => item.branch)).toEqual(["still-running"]);
        const restarted = yield* f.make;
        yield* restarted.register(f.input);
        expect((yield* f.snapshots(restarted)).map((item) => item.branch)).toEqual([
          "still-running",
        ]);
        const stored = JSON.parse(
          yield* f.fs.readFileString(`${f.cwd}/userdata/ci-activities.json`),
        ) as Array<{ activity: CiActivity }>;
        expect(stored.find((item) => item.activity.id === id)?.activity.attempts.repair).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "discovers local pushes without treating fetches as pushes or using the current local HEAD",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const service = yield* f.make;
        const sha = "b".repeat(40);
        const input = {
          cwd: f.cwd,
          threads: [{ id: f.input.threadId, branch: "local", worktreePath: null }],
        };
        f.setLocalPushes(`refs/remotes/origin/published@{0}\0${sha}\0fetch origin: fast-forward\n`);
        yield* service.discoverLocalPushes(input);
        expect(yield* f.snapshots(service)).toEqual([]);
        yield* TestClock.adjust("20 seconds");
        f.setLocalPushes(`refs/remotes/origin/published@{0}\0${sha}\0update by push\n`);
        yield* service.withPublication(f.cwd, service.discoverLocalPushes(input));
        expect(yield* f.snapshots(service)).toEqual([]);
        yield* service.discoverLocalPushes(input);
        expect((yield* f.snapshots(service))[0]).toMatchObject({
          sha,
          branch: "published",
          localBranch: "local",
          threadId: f.input.threadId,
        });
        yield* service.discoverLocalPushes(input);
        expect((yield* f.snapshots(service)).length).toBe(1);
        yield* TestClock.adjust("20 seconds");
        f.setLocalPushes(`refs/remotes/origin/published@{0}\0${"c".repeat(40)}\0update by push\n`);
        yield* service.discoverLocalPushes({
          ...input,
          threads: [...input.threads, { ...input.threads[0]!, id: ThreadId.make("another") }],
        });
        expect((yield* f.snapshots(service))[0]?.threadId).toBeNull();
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refreshes external retries without resetting allowances or restoring dismissed entries",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const service = yield* f.make;
        yield* service.register(f.input);
        yield* service.sweep;
        yield* service.sweep;
        expect((yield* f.snapshots(service))[0]?.state).toBe("failed");
        expect(f.posts()).toBe(1);
        f.setMatch(1);
        yield* service.register({ ...f.input, branch: "dismissed" });
        yield* service.sweep;
        yield* service.dismiss(
          (yield* f.snapshots(service)).find((item) => item.branch === "dismissed")!.id,
        );
        f.setPipeline({
          ...f.pipeline()!,
          status: "running",
          jobs: [{ ...f.pipeline()!.jobs[0]!, status: "running" }],
        });
        const before = f.reads();
        yield* service.refresh;
        expect(f.reads() - before).toBe(1);
        expect((yield* f.snapshots(service))[0]).toMatchObject({
          state: "running",
          attempts: { repair: 1 },
        });
        expect(f.posts()).toBe(1);
        const restarted = yield* f.make;
        f.setPipeline({
          ...f.pipeline()!,
          status: "success",
          jobs: [{ ...f.pipeline()!.jobs[0]!, status: "success" }],
        });
        yield* restarted.refresh;
        expect(yield* f.snapshots(restarted)).toEqual([]);
        const finished = f.reads();
        yield* restarted.refresh;
        expect(f.reads()).toBe(finished);
      }).pipe(Effect.scoped),
  );

  it.effect("tracks the push destination instead of the comparison upstream", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const service = yield* f.make;
      yield* service.recordPush({ cwd: f.cwd, branch: "feature", threadId: f.input.threadId });
      const activity = (yield* f.snapshots(service))[0];
      expect(activity).toMatchObject({
        branch: "feature",
        localBranch: "feature",
        host: "gitlab.example",
        repository: "acme/app",
        sha: f.input.sha,
      });
      expect(f.commands).toContainEqual(["remote", "get-url", "--push", "fork"]);
      expect(f.reads()).toBe(0);
      yield* service.recordPush({
        cwd: f.cwd,
        branch: "feature",
        remoteName: "stack-remote",
        threadId: f.input.threadId,
      });
      expect(f.commands).toContainEqual(["remote", "get-url", "--push", "stack-remote"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "returns an unresolved failure to its originating thread only once across restarts",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.fs.writeFileString(
          `${f.cwd}/.t3code/ci.json`,
          '{"onUnresolvedFailure":{"action":"resume-originating-thread","instructions":"Diagnose this failure"}}',
        );
        const notified = yield* Deferred.make<void>();
        const deliveries: string[] = [];
        const wake = (activity: CiActivity) =>
          Effect.sync(() => {
            deliveries.push(activity.threadId!);
          }).pipe(Effect.andThen(Deferred.succeed(notified, undefined)), Effect.as(true));
        const service = yield* f.make;
        yield* service.register(f.input);
        yield* service.start(wake);
        yield* Deferred.await(notified);
        yield* service.sweep;
        const restarted = yield* f.make;
        yield* restarted.start(wake);
        yield* restarted.sweep;
        f.setPipeline({
          ...f.pipeline()!,
          status: "running",
          jobs: [{ ...f.pipeline()!.jobs[0]!, status: "running" }],
        });
        yield* restarted.refresh;
        f.setPipeline({
          ...f.pipeline()!,
          status: "failed",
          jobs: [{ ...f.pipeline()!.jobs[0]!, status: "failed" }],
        });
        yield* restarted.refresh;
        expect(deliveries).toEqual([f.input.threadId]);
      }).pipe(Effect.scoped),
  );
  it.effect("starts CI discovery after publication ends without taking a checkout lease", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const service = yield* f.make;
      yield* service.withPublication(
        f.cwd,
        Effect.gen(function* () {
          yield* service.register(f.input);
          yield* service.sweep;
          expect(f.reads()).toBe(0);
        }),
      );
      yield* service.sweep;
      expect(f.reads()).toBeGreaterThan(0);
    }).pipe(Effect.scoped),
  );

  it.effect("retains a consumed allowance when a recovery POST response is lost", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const service = yield* f.make;
      f.loseResponse();
      yield* service.register(f.input);
      yield* service.sweep;
      expect((yield* f.snapshots(service))[0]?.attempts.repair).toBe(1);
      const restarted = yield* f.make;
      yield* restarted.sweep;
      expect(f.posts()).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("persists retry allowances across restart and waits for actual pipeline success", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const first = yield* f.make;
      yield* first.register(f.input);
      expect(f.reads()).toBe(0);
      yield* first.sweep;
      expect(f.posts()).toBe(1);
      expect((yield* f.snapshots(first))[0]?.state).toBe("recovering");
      const restarted = yield* f.make;
      yield* restarted.register(f.input);
      yield* restarted.sweep;
      expect(f.posts()).toBe(1);
      expect((yield* f.snapshots(restarted))[0]?.state).toBe("failed");
      const nextInput = { ...f.input, sha: "b".repeat(40) };
      yield* restarted.register(nextInput);
      f.setPipeline({
        ...f.pipeline()!,
        status: "running",
        jobs: [{ ...f.pipeline()!.jobs[0]!, status: "running" }],
      });
      yield* restarted.sweep;
      expect((yield* f.snapshots(restarted))[0]?.state).toBe("running");
      f.setPipeline({
        ...f.pipeline()!,
        status: "success",
        jobs: [{ ...f.pipeline()!.jobs[0]!, status: "success" }],
      });
      yield* restarted.sweep;
      expect((yield* f.snapshots(restarted)).some((item) => item.sha === nextInput.sha)).toBe(
        false,
      );
      const afterSuccess = yield* f.make;
      expect(yield* f.snapshots(afterSuccess)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["waiting", "failed", "cancelled", "skipped"] as const)(
    "supersedes older %s pushes and refuses recovery for a remotely changed head",
    (state) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const service = yield* f.make;
        yield* service.register(f.input);
        if (state !== "waiting") {
          f.setMatch(1);
          f.setPipeline({
            ...f.pipeline()!,
            status: state === "cancelled" ? "canceled" : state,
          });
          yield* service.sweep;
          expect((yield* f.snapshots(service))[0]?.state).toBe(state);
        }
        yield* service.register({ ...f.input, sha: "b".repeat(40) });
        expect((yield* f.snapshots(service)).map((item) => item.sha)).toEqual(["b".repeat(40)]);
        const stored = JSON.parse(
          yield* f.fs.readFileString(`${f.cwd}/userdata/ci-activities.json`),
        ) as Array<{ activity: CiActivity }>;
        expect(stored.find((item) => item.activity.sha === f.input.sha)?.activity.state).toBe(
          "superseded",
        );
        f.setCurrent(false);
        yield* service.sweep;
        expect(f.posts()).toBe(0);
        expect(yield* f.snapshots(service)).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("supersedes restored failures only for the same repository and branch", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.setMatch(1);
      const first = yield* f.make;
      yield* first.register(f.input);
      yield* first.sweep;
      const filename = `${f.cwd}/userdata/ci-activities.json`;
      const older = JSON.parse(yield* f.fs.readFileString(filename)) as Array<{
        activity: CiActivity;
      }>;
      yield* first.register({ ...f.input, sha: "b".repeat(40) });
      yield* first.sweep;
      yield* first.register({ ...f.input, branch: "other" });
      yield* first.register({ ...f.input, repository: "acme/other" });
      yield* first.register({ ...f.input, host: "other.example" });
      const current = JSON.parse(yield* f.fs.readFileString(filename)) as Array<{
        activity: CiActivity;
      }>;
      // Restore the pre-supersession record to model history written by older servers.
      yield* f.fs.writeFileString(
        filename,
        JSON.stringify([
          ...current.filter((record) => record.activity.id !== older[0]!.activity.id),
          ...older,
        ]),
      );
      const restarted = yield* f.make;
      const activities = yield* f.snapshots(restarted);
      expect(activities.find((item) => item.id === older[0]!.activity.id)).toBeUndefined();
      expect(activities).toHaveLength(4);
      yield* restarted.sweep;
      expect(f.posts()).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("does not notify an old failure when a new push arrives during its CI read", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.fs.writeFileString(
        `${f.cwd}/.t3code/ci.json`,
        '{"onUnresolvedFailure":{"action":"resume-originating-thread","instructions":"Diagnose"}}',
      );
      const gate = { started: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
      f.setReadGate(gate);
      const notified: string[] = [];
      const service = yield* f.make;
      yield* service.register(f.input);
      yield* service.start((activity) =>
        Effect.sync(() => {
          notified.push(activity.sha);
          return true;
        }),
      );
      yield* Deferred.await(gate.started);
      yield* service.register({ ...f.input, sha: "b".repeat(40), threadId: null });
      yield* Deferred.succeed(gate.release, undefined);
      yield* service.sweep;
      expect(notified).toEqual([]);
      expect((yield* f.snapshots(service)).map((item) => item.sha)).toEqual(["b".repeat(40)]);
    }).pipe(Effect.scoped),
  );

  it.effect("reports classifier errors and never retries unclassified failures", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const service = yield* f.make;
      for (const exit of [1, 2]) {
        f.setMatch(exit);
        yield* service.register({ ...f.input, sha: String(exit).repeat(40) });
        yield* service.sweep;
        const activity = (yield* f.snapshots(service)).find(
          (item) => item.sha === String(exit).repeat(40),
        );
        expect(activity?.state).toBe("failed");
        if (exit === 2) expect(activity?.label).toContain("classifier broke");
      }
      expect(f.posts()).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps tracking without a pipeline and accepts configured manual reset jobs", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.fs.writeFileString(
        `${f.cwd}/.t3code/ci.json`,
        '{"recovery":{"reset":{"jobs":["test"],"match":["classify"],"action":{"type":"play-job","name":"reset:stack"},"maxAttempts":1}}}',
      );
      const service = yield* f.make;
      f.setPipeline(null);
      yield* service.register(f.input);
      yield* service.sweep;
      expect((yield* f.snapshots(service))[0]?.state).toBe("waiting");
      f.setPipeline({
        id: "12",
        sha: "merge",
        status: "failed",
        url: "https://git.example/pipelines/12",
        jobs: [
          { id: "34", name: "test", status: "failed", url: null, allowFailure: false },
          { id: "35", name: "reset:stack", status: "manual", url: null, allowFailure: true },
        ],
      });
      yield* service.sweep;
      expect(f.posts()).toBe(1);
      f.setPipeline({
        ...f.pipeline()!,
        jobs: f
          .pipeline()!
          .jobs.map((job) => (job.name === "reset:stack" ? { ...job, status: "running" } : job)),
      });
      yield* service.sweep;
      expect((yield* f.snapshots(service))[0]?.state).toBe("recovering");
      expect(f.posts()).toBe(1);
    }).pipe(Effect.scoped),
  );
});

it.live("reads actual push reflogs after a checkout switch and ignores a fetched branch", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-push-" });
    const cwd = `${directory}/checkout`;
    const bare = `${directory}/remote.git`;
    const host = yield* SourceControlHost.SourceControlHost;
    const run = (...args: string[]) =>
      host.process
        .run({ operation: "test", command: "git", cwd: directory, args })
        .pipe(Effect.map((result) => result.stdout));
    yield* run("init", "--bare", bare);
    yield* run("init", "-b", "main", cwd);
    const git = (...args: string[]) => run("-C", cwd, ...args);
    yield* git("config", "user.name", "CI discovery test");
    yield* git("config", "user.email", "ci@example.test");
    yield* git("config", "core.logAllRefUpdates", "true");
    yield* git("commit", "--allow-empty", "-m", "base");
    yield* git("switch", "-c", "local");
    yield* git("remote", "add", "origin", "https://git.example/acme/app.git");
    yield* fs.makeDirectory(`${cwd}/.t3code`);
    yield* fs.writeFileString(`${cwd}/.t3code/ci.json`, "{}");
    const service = yield* Monitor.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.effect(
            Providers.SourceControlProviderRegistry,
            Providers.makeWithProviders([]),
          ).pipe(
            Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(Process.layer))),
            Layer.provide(ServerSettings.layerTest()),
          ),
          Process.layer,
          Git.layer,
        ).pipe(
          Layer.provideMerge(ServerConfig.layerTest(cwd, directory)),
          Layer.provide(NodeCrypto.layer),
        ),
      ),
    );
    // Only these commands override the fixture URL; discovery sees a normal forge remote.
    yield* git("-c", `remote.origin.pushurl=${bare}`, "push", "-u", "origin", "local:published");
    const sha = (yield* git("rev-parse", "HEAD")).trim();
    yield* run("--git-dir", bare, "update-ref", "refs/heads/fetched", sha);
    yield* git("fetch", bare, "+refs/heads/*:refs/remotes/origin/*");
    yield* git("commit", "--allow-empty", "-m", "not pushed");
    yield* git("switch", "main");
    const threadId = ThreadId.make("external-push-thread");
    yield* service.discoverLocalPushes({
      cwd,
      threads: [{ id: threadId, branch: "local", worktreePath: null }],
    });
    const activities = Option.getOrThrow(yield* Stream.runHead(service.subscribe));
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({
      sha,
      branch: "published",
      localBranch: "local",
      threadId,
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, TestSourceControlHost.layerWithRealGit())),
  ),
);
