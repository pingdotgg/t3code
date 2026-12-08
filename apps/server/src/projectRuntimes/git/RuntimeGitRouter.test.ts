// @effect-diagnostics nodeBuiltinImport:off - The fixture repositories are built with the real git binary before any Effect runs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, afterAll, beforeAll, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ProjectRuntimeId,
  RuntimeStartNotApprovedError,
  type ProjectRuntimeConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { ProcessRunner } from "../../processRunner.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import {
  ProjectRuntimeResolver,
  type ProjectRuntimeResolution,
} from "../ProjectRuntimeResolver.ts";
import { RuntimeService } from "../RuntimeService.ts";
import {
  GitRuntimeRouterSlot,
  RuntimeGitUnavailableError,
  make,
  runsGitInRuntime,
  runtimeGitTempDirectory,
  type GitRoutePlan,
} from "./RuntimeGitRouter.ts";

const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const runtimeId = ProjectRuntimeId.make("dev");

const runtimeWith = (routes: ProjectRuntimeConfig["routes"] = {}): ProjectRuntimeConfig => ({
  displayName: "Devcontainer (dev)",
  status: { args: ["true"], runningPattern: "running" },
  start: { args: ["true"] },
  exec: { args: ["dev", "exec", "-i", "--"], failureExitCode: 125 },
  routes,
});

const settingsWith = (runtimes: ServerSettings["runtimes"]) => ({ runtimes }) as ServerSettings;

const fixture = {
  base: "",
  main: "",
  linked: "",
  linkedApp: "",
  app: "",
  other: "",
};

const git = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@test.com", ...args],
    { cwd, stdio: "ignore" },
  );

beforeAll(() => {
  fixture.base = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-git-router-")),
  );
  fixture.main = NodePath.join(fixture.base, "main");
  fixture.app = NodePath.join(fixture.main, "packages", "app");
  fixture.linked = NodePath.join(fixture.base, "linked");
  fixture.linkedApp = NodePath.join(fixture.linked, "packages", "app");
  fixture.other = NodePath.join(fixture.base, "other");
  NodeFS.mkdirSync(fixture.app, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(fixture.app, "index.txt"), "app\n");
  git(fixture.main, "init", "-q");
  git(fixture.main, "add", ".");
  git(fixture.main, "commit", "-q", "-m", "initial");
  git(fixture.main, "worktree", "add", "-q", fixture.linked, "-b", "linked-branch");
  NodeFS.mkdirSync(fixture.other);
  git(fixture.other, "init", "-q");
});

afterAll(() => {
  NodeFS.rmSync(fixture.base, { recursive: true, force: true });
});

const dyingSpawner = ChildProcessSpawner.make(() =>
  Effect.die("Resolving a project must not spawn a process"),
);

interface HarnessOptions {
  readonly runtime?: ProjectRuntimeConfig;
  readonly state?: "running" | "stopped";
  readonly settings?: ServerSettings;
  readonly rows?: ReadonlyArray<{ readonly projectId: ProjectId; readonly workspaceRoot: string }>;
  readonly dyingStore?: boolean;
  readonly gateEnsureReady?: boolean;
  readonly ensureReady?: RuntimeService["Service"]["ensureReady"];
}

const makeHarness = Effect.fn("makeHarness")(function* (options: HarnessOptions = {}) {
  const runtime = options.runtime ?? runtimeWith();
  const state = { current: options.state ?? "running" };
  const resolution: { current: ProjectRuntimeResolution } = {
    current: { kind: "runtime", source: "chosen", runtimeId, runtime },
  };
  const rows = options.rows ?? [
    { projectId: projectA, workspaceRoot: fixture.main },
    { projectId: projectB, workspaceRoot: fixture.app },
  ];
  const storeLists: Array<ReadonlyArray<string> | undefined> = [];
  const ensureInputs: Array<unknown> = [];
  const worktreeChanges: Array<ProjectId> = [];
  const ensureCalled = yield* Queue.unbounded<void>();
  const gate = yield* Deferred.make<void>();
  if (!options.gateEnsureReady) yield* Deferred.succeed(gate, undefined);

  const changes = yield* Queue.unbounded<ServerSettings>();
  const pulls = yield* Queue.unbounded<void>();
  const settings = options.settings ?? settingsWith({ [runtimeId]: runtime });
  const settingsService = {
    getSettings: Effect.succeed(settings),
    // A pull after an element means the router has finished handling it.
    subscribeChanges: Effect.succeed(
      Stream.fromEffectRepeat(
        Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
      ),
    ),
  };
  const store = {
    list: (input?: { readonly workspaceRoots?: ReadonlyArray<string> }) =>
      options.dyingStore
        ? Effect.die("The project store must not be read")
        : Effect.sync(() => {
            storeLists.push(input?.workspaceRoots);
            return rows.filter((row) => input?.workspaceRoots?.includes(row.workspaceRoot));
          }),
  };
  const runtimeService = {
    runState: () => Effect.succeed(state.current),
    ensureReady:
      options.ensureReady ??
      ((input: unknown) =>
        Effect.sync(() => ensureInputs.push(input)).pipe(
          Effect.andThen(Queue.offer(ensureCalled, undefined)),
          Effect.andThen(Deferred.await(gate)),
        )),
    reportExecExit: () => Effect.void,
    reportWorktreeChange: (id: ProjectId) => Effect.sync(() => worktreeChanges.push(id)),
  };
  const resolver = { resolve: () => Effect.sync(() => resolution.current) };

  const router = yield* make.pipe(
    Effect.provideService(ServerSettingsService, settingsService as never),
    Effect.provideService(ProjectStoreV2, store as never),
    Effect.provideService(RuntimeService, runtimeService as never),
    Effect.provideService(ProjectRuntimeResolver, resolver as never),
    Effect.provideService(ProcessRunner, {
      run: () => Effect.die("Resolving a project must not run a process"),
    } as never),
  );

  let pushes = 0;
  let pullsTaken = 0;
  const pushSettings = Effect.fn("pushSettings")(function* (next: ServerSettings) {
    pushes += 1;
    yield* Queue.offer(changes, next);
    while (pullsTaken < pushes + 1) {
      yield* Queue.take(pulls);
      pullsTaken += 1;
    }
  });

  return {
    router,
    state,
    resolution,
    storeLists,
    ensureInputs,
    worktreeChanges,
    ensureCalled,
    releaseEnsureReady: Deferred.succeed(gate, undefined),
    pushSettings,
    runtime,
  };
});

const test = <A, E>(
  name: string,
  body: () => Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem | Path.Path>,
) =>
  it.effect(name, () =>
    body().pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, dyingSpawner),
    ),
  );

const planFor = (
  harness: Effect.Success<ReturnType<typeof makeHarness>>,
  args: ReadonlyArray<string>,
  cwd = fixture.main,
) => harness.router.plan({ args, cwd });

const tagOf = (plan: GitRoutePlan) => (plan._tag === "host" ? `host:${plan.fallback}` : "routed");

describe("RuntimeGitRouter fast path", () => {
  test("never reads the project store when no runtimes are configured", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ settings: settingsWith(undefined), dyingStore: true });
      assert.equal(tagOf(yield* planFor(harness, ["commit", "-m", "x"])), "host:none");
      assert.isUndefined(yield* harness.router.tempDirectory(fixture.main));
    }));

  test("never reads the project store when the runtimes map is empty", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ settings: settingsWith({}), dyingStore: true });
      assert.equal(tagOf(yield* planFor(harness, ["status"])), "host:none");
    }));
});

describe("RuntimeGitRouter resolution", () => {
  test("resolves the main checkout, a linked worktree and a subfolder project", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const rootOf = (cwd: string) =>
        harness.router.routedProject(cwd).pipe(Effect.map((project) => project?.projectRoot));
      assert.equal(yield* rootOf(fixture.main), fixture.main);
      assert.equal(yield* rootOf(fixture.linked), fixture.main);
      assert.equal(yield* rootOf(fixture.linkedApp), fixture.app);
      assert.equal(yield* rootOf(fixture.app), fixture.app);
    }));

  test("finds the git common dir of a linked worktree through its .git file", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const project = yield* harness.router.routedProject(fixture.linked);
      assert.equal(project?.gitCommonDir, NodePath.join(fixture.main, ".git"));
    }));

  test("resolves an unrelated repository to the host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      assert.isUndefined(yield* harness.router.routedProject(fixture.other));
      assert.equal(tagOf(yield* planFor(harness, ["status"], fixture.other)), "host:none");
    }));

  test("resolves a host project to the host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      harness.resolution.current = { kind: "host", source: "chosen" };
      assert.isUndefined(yield* harness.router.routedProject(fixture.main));
      assert.equal(tagOf(yield* planFor(harness, ["commit"])), "host:none");
    }));

  test("applies -C when it picks the directory to resolve", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const plan = yield* harness.router.plan({
        args: ["-C", fixture.other, "status"],
        cwd: fixture.main,
      });
      assert.equal(tagOf(plan), "host:none");
    }));

  test("asks the store once for every candidate root", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.router.routedProject(fixture.linkedApp);
      assert.equal(harness.storeLists.length, 1);
      assert.deepStrictEqual(harness.storeLists[0], [
        fixture.linkedApp,
        NodePath.join(fixture.linked, "packages"),
        fixture.linked,
        fixture.app,
        NodePath.join(fixture.main, "packages"),
        fixture.main,
      ]);
    }));

  test("serves a repeated lookup from its cache", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.router.routedProject(fixture.main);
      yield* harness.router.routedProject(fixture.main);
      assert.equal(harness.storeLists.length, 1);
    }));

  test("looks a positive location up again after 10 minutes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.router.routedProject(fixture.main);
      yield* TestClock.adjust("599 seconds");
      yield* harness.router.routedProject(fixture.main);
      assert.equal(harness.storeLists.length, 1);
      yield* TestClock.adjust("2 seconds");
      yield* harness.router.routedProject(fixture.main);
      assert.equal(harness.storeLists.length, 2);
    }));

  test("looks a null location up again after 60 seconds", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.router.routedProject(fixture.other);
      const before = harness.storeLists.length;
      yield* TestClock.adjust("59 seconds");
      yield* harness.router.routedProject(fixture.other);
      assert.equal(harness.storeLists.length, before);
      yield* TestClock.adjust("2 seconds");
      yield* harness.router.routedProject(fixture.other);
      assert.equal(harness.storeLists.length, before + 1);
    }));

  test("tells the runtime service before a worktree add, not before a status", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* planFor(harness, ["status"]);
      assert.deepStrictEqual(harness.worktreeChanges, []);
      yield* planFor(harness, ["worktree", "add", "../x"]);
      assert.deepStrictEqual(harness.worktreeChanges, [projectA]);
    }));

  test("stops serving a stale Run in after the settings change", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      assert.equal(tagOf(yield* planFor(harness, ["commit"])), "routed");
      harness.resolution.current = { kind: "host", source: "chosen" };
      assert.equal(tagOf(yield* planFor(harness, ["commit"])), "routed");
      yield* harness.pushSettings(settingsWith({ [runtimeId]: harness.runtime }));
      assert.equal(tagOf(yield* planFor(harness, ["commit"])), "host:none");
    }));
});

describe("RuntimeGitRouter routes", () => {
  const calls = {
    commit: ["commit", "-m", "x"],
    updateRef: ["update-ref", "refs/heads/x", "abc"],
    status: ["status"],
  };

  test("routes nothing under none", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ runtime: runtimeWith({ git: "none" }) });
      for (const args of Object.values(calls)) {
        assert.equal(tagOf(yield* planFor(harness, args)), "host:none");
      }
      assert.equal(harness.ensureInputs.length, 0);
    }));

  test("routes only the calls that run hooks under hooks", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ runtime: runtimeWith({ git: "hooks" }) });
      assert.equal(tagOf(yield* planFor(harness, calls.commit)), "routed");
      assert.equal(tagOf(yield* planFor(harness, calls.updateRef)), "host:none");
      assert.equal(tagOf(yield* planFor(harness, calls.status)), "host:none");
      assert.equal(harness.ensureInputs.length, 1);
    }));

  test("routes every call under all", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ runtime: runtimeWith({ git: "all" }) });
      for (const args of Object.values(calls)) {
        assert.equal(tagOf(yield* planFor(harness, args)), "routed");
      }
    }));
});

describe("RuntimeGitRouter stopped runtime", () => {
  test("lets a read-only call follow gitWhenStopped host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        runtime: runtimeWith({ gitWhenStopped: "host" }),
        state: "stopped",
      });
      assert.equal(tagOf(yield* planFor(harness, ["status"])), "host:host");
      assert.equal(harness.ensureInputs.length, 0);
    }));

  test("lets a read-only call follow gitWhenStopped start", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        runtime: runtimeWith({ gitWhenStopped: "start" }),
        state: "stopped",
      });
      assert.equal(tagOf(yield* planFor(harness, ["status"])), "routed");
      assert.equal(harness.ensureInputs.length, 1);
    }));

  test("fails mutating git until a person starts the runtime, then starts it", () =>
    Effect.gen(function* () {
      const approved = { current: false };
      let starts = 0;
      const harness = yield* makeHarness({
        state: "stopped",
        ensureReady: ({ projectId }) =>
          approved.current
            ? Effect.sync(() => {
                starts += 1;
                return null;
              })
            : Effect.fail(
                new RuntimeStartNotApprovedError({
                  projectId,
                  runtimeId,
                  displayName: "Devcontainer (dev)",
                }),
              ),
      });
      const error = yield* planFor(harness, ["commit", "-m", "x"]).pipe(Effect.flip);
      assert.instanceOf(error, RuntimeGitUnavailableError);
      assert.equal(
        error.message,
        "Git can't run in Devcontainer (dev) because it is stopped. Start it from thread details or the Runtime tab, then try again.",
      );
      approved.current = true;
      assert.equal(tagOf(yield* planFor(harness, ["commit", "-m", "x"])), "routed");
      assert.equal(starts, 1);
    }));

  test("lets a read-only call follow gitWhenStopped fail", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        runtime: runtimeWith({ gitWhenStopped: "fail" }),
        state: "stopped",
      });
      const error = yield* planFor(harness, ["status"]).pipe(Effect.flip);
      assert.instanceOf(error, RuntimeGitUnavailableError);
      assert.equal(error.reason, "stopped");
      assert.include(error.message, "Devcontainer (dev)");
      assert.equal(harness.ensureInputs.length, 0);
    }));

  it.effect.each(["start", "host", "fail"] as const)(
    "makes the runtime ready for update-ref and fetch under gitWhenStopped %s",
    (gitWhenStopped) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          runtime: runtimeWith({ gitWhenStopped }),
          state: "stopped",
        });
        const plan = yield* planFor(harness, ["update-ref", "refs/heads/x", "abc"]);
        assert.equal(plan._tag, "routed");
        assert.equal(harness.ensureInputs.length, 1);
        yield* planFor(harness, ["fetch", "origin"]);
        assert.equal(harness.ensureInputs.length, 2);
      }).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, dyingSpawner),
      ),
  );

  it.effect.each(["start", "host", "fail"] as const)(
    "still makes the runtime ready for background git under gitWhenStopped %s",
    (gitWhenStopped) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          runtime: runtimeWith({ gitWhenStopped }),
          state: "stopped",
        });
        yield* Effect.gen(function* () {
          yield* planFor(harness, ["fetch", "origin"]);
          yield* planFor(harness, ["update-ref", "refs/heads/x", "abc"]);
        }).pipe(
          Effect.provideService(GitVcsDriver.BackgroundGitWork, true),
          Effect.provideService(VcsProcess.Background, true),
        );
        assert.equal(harness.ensureInputs.length, 2);
      }).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, dyingSpawner),
      ),
  );
});

describe("RuntimeGitRouter silent start", () => {
  const captureLogs = () => {
    const entries: Array<{
      readonly level: string;
      readonly message: unknown;
      readonly annotations: Record<string, unknown>;
    }> = [];
    const layer = Logger.layer(
      [
        Logger.make((options) => {
          const { level, message, annotations } = Logger.formatStructured.log(options);
          entries.push({ level, message, annotations });
        }),
      ],
      { mergeWithExisting: false },
    );
    return { entries, layer };
  };

  test("passes no thread notice to ensureReady", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ state: "stopped" });
      yield* planFor(harness, ["update-ref", "refs/heads/x", "abc"]);
      assert.deepStrictEqual(harness.ensureInputs, [{ projectId: projectA }]);
    }));

  test("logs one info line for three concurrent fetches that wait on one start", () =>
    Effect.gen(function* () {
      const logs = captureLogs();
      yield* Effect.gen(function* () {
        const harness = yield* makeHarness({ state: "stopped", gateEnsureReady: true });
        const fibers = yield* Effect.forEach([1, 2, 3], () =>
          Effect.forkChild(planFor(harness, ["fetch", "origin"])),
        );
        yield* Queue.take(harness.ensureCalled);
        yield* Queue.take(harness.ensureCalled);
        yield* Queue.take(harness.ensureCalled);
        yield* harness.releaseEnsureReady;
        yield* Effect.forEach(fibers, Fiber.join);
      }).pipe(Effect.provide(logs.layer));
      const infos = logs.entries.filter((entry) => entry.level === "INFO");
      assert.equal(infos.length, 1);
      assert.deepInclude(infos[0]!.annotations, {
        runtimeId: "dev",
        runtimeName: "Devcontainer (dev)",
        projectRoot: fixture.main,
        gitSubcommand: "fetch",
      });
    }));

  test("logs nothing when the runtime is already running", () =>
    Effect.gen(function* () {
      const logs = captureLogs();
      yield* Effect.gen(function* () {
        const harness = yield* makeHarness({ state: "running" });
        yield* planFor(harness, ["fetch", "origin"]);
        assert.equal(harness.ensureInputs.length, 1);
      }).pipe(Effect.provide(logs.layer));
      assert.deepStrictEqual(logs.entries, []);
    }));
});

describe("RuntimeGitRouter temp directory", () => {
  test("is the common dir's t3code-tmp for a routed project, from a worktree too", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const expected = NodePath.join(fixture.main, ".git", "t3code-tmp");
      assert.equal(yield* harness.router.tempDirectory(fixture.main), expected);
      assert.equal(yield* harness.router.tempDirectory(fixture.linked), expected);
      assert.isTrue(NodeFS.statSync(expected).isDirectory());
    }));

  test("is undefined for a host project and for an unrelated repository", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      assert.isUndefined(yield* harness.router.tempDirectory(fixture.other));
      harness.resolution.current = { kind: "host", source: "chosen" };
      yield* harness.pushSettings(settingsWith({ [runtimeId]: harness.runtime }));
      assert.isUndefined(yield* harness.router.tempDirectory(fixture.main));
    }));

  test("is undefined when the project routes git nowhere", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ runtime: runtimeWith({ git: "none" }) });
      assert.isUndefined(yield* harness.router.tempDirectory(fixture.main));
    }));

  test("reads the installed router through the slot and answers undefined without one", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const expected = NodePath.join(fixture.main, ".git", "t3code-tmp");
      assert.equal(
        yield* runtimeGitTempDirectory(fixture.main).pipe(
          Effect.provideService(GitRuntimeRouterSlot, { current: harness.router }),
        ),
        expected,
      );
      assert.isUndefined(
        yield* runtimeGitTempDirectory(fixture.main).pipe(
          Effect.provideService(GitRuntimeRouterSlot, { current: undefined }),
        ),
      );
    }));
});

describe("RuntimeGitRouter read-only routing", () => {
  const probe = ["rev-parse", "--is-inside-work-tree"];

  const cases = [
    { routes: {}, state: "running", inRuntime: true },
    { routes: { gitWhenStopped: "host" }, state: "stopped", inRuntime: false },
    { routes: { gitWhenStopped: "start" }, state: "stopped", inRuntime: true },
    { routes: { gitWhenStopped: "fail" }, state: "stopped", inRuntime: true },
    { routes: { git: "hooks" }, state: "running", inRuntime: false },
  ] as const;

  test("answers as a read-only call would route now, starting nothing", () =>
    Effect.gen(function* () {
      for (const { routes, state, inRuntime } of cases) {
        const harness = yield* makeHarness({ runtime: runtimeWith(routes), state });
        assert.equal(
          yield* harness.router.routesReadsToRuntime(fixture.main),
          inRuntime,
          `${JSON.stringify(routes)} while ${state}`,
        );
        assert.deepStrictEqual(harness.ensureInputs, []);
        if (state === "running") {
          assert.equal(tagOf(yield* planFor(harness, probe)), inRuntime ? "routed" : "host:none");
        }
      }
    }));

  test("answers false for a host project and through the slot without a router", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      assert.isTrue(
        yield* runsGitInRuntime(fixture.main).pipe(
          Effect.provideService(GitRuntimeRouterSlot, { current: harness.router }),
        ),
      );
      assert.isFalse(
        yield* runsGitInRuntime(fixture.main).pipe(
          Effect.provideService(GitRuntimeRouterSlot, { current: undefined }),
        ),
      );
      harness.resolution.current = { kind: "host", source: "chosen" };
      yield* harness.pushSettings(settingsWith({ [runtimeId]: harness.runtime }));
      assert.isFalse(yield* harness.router.routesReadsToRuntime(fixture.main));
    }));
});
