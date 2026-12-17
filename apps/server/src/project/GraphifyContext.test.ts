import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, beforeEach, it } from "@effect/vitest";
import { ProjectId, ThreadId, type Project } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import * as GraphifyContext from "./GraphifyContext.ts";
import * as ProjectService from "./ProjectService.ts";

const projectId = ProjectId.make("project:graphify");
const threadId = ThreadId.make("thread:graphify");
const project = { id: projectId, workspaceRoot: "/work/project" } as Project;

const runOutput = (stdout: string, stdoutTruncated = false): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: 0 as ProcessRunner.ProcessRunOutput["code"],
  timedOut: false,
  stdoutTruncated,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const runs = { count: 0 };
const queries: string[] = [];

beforeEach(() => {
  runs.count = 0;
  queries.length = 0;
});

const layerFor = (input: {
  readonly hasGraph: boolean;
  readonly run: ProcessRunner.ProcessRunner["Service"]["run"];
}) =>
  GraphifyContext.layerWithoutRunner.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ProjectService.ProjectService, {
          getById: () => Effect.succeedSome(project),
        } as unknown as ProjectService.ProjectService["Service"]),
        Layer.succeed(ProcessRunner.ProcessRunner, { run: input.run }),
        FileSystem.layerNoop({ exists: () => Effect.succeed(input.hasGraph) }),
        Path.layer,
      ),
    ),
  );

const turnContext = Effect.fn("test.turnContext")(function* (query = "how does auth work") {
  const graphify = yield* GraphifyContext.GraphifyContext;
  return yield* graphify.turnContext({ projectId, threadId, query });
});

it("passes the query as one argv entry, never through a shell", () => {
  expect(GraphifyContext.graphifyQueryArgs('a "b" && c', "/p/graphify-out/graph.json")).toEqual([
    "query",
    'a "b" && c',
    "--graph",
    "/p/graphify-out/graph.json",
  ]);
});

it.effect("turnContext returns null when graph.json is missing", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* turnContext(), null);
  }).pipe(
    Effect.provide(layerFor({ hasGraph: false, run: () => Effect.die("graphify must not run") })),
  ),
);

it.effect("turnContext returns null when graphify is not on PATH", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* turnContext(), null);
  }).pipe(
    Effect.provide(
      layerFor({
        hasGraph: true,
        run: () =>
          Effect.fail(
            new ProcessRunner.ProcessSpawnError({
              command: "graphify",
              argumentCount: 0,
              cause: new Error("ENOENT"),
            }),
          ),
      }),
    ),
  ),
);

it.effect("turnContext returns null after the 5 s timeout", () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(turnContext());
    yield* TestClock.adjust("4 seconds");
    assert.isUndefined(fiber.pollUnsafe());
    yield* TestClock.adjust("1 second");
    assert.strictEqual(yield* Fiber.join(fiber), null);
  }).pipe(Effect.provide(layerFor({ hasGraph: true, run: () => Effect.never }))),
);

it.effect("turnContext formats graph output, caps it at 4096 chars and records the injection", () =>
  Effect.gen(function* () {
    const graphify = yield* GraphifyContext.GraphifyContext;
    assert.strictEqual(yield* graphify.lastInjection(threadId), null);
    const context = yield* turnContext();
    assert.isString(context);
    assert.isTrue(context!.startsWith("Graph context:\n```\n"));
    assert.isTrue(context!.endsWith("\n[truncated]\n```\n"));
    assert.isBelow(context!.length, 4 * 1024 + 100);
    const injection = yield* graphify.lastInjection(threadId);
    assert.strictEqual(injection?.tokens, Math.ceil(context!.length / 4));
  }).pipe(
    Effect.provide(
      layerFor({ hasGraph: true, run: () => Effect.succeed(runOutput("x".repeat(10_000))) }),
    ),
  ),
);

const withGraphRoot = <A, E>(
  run: ProcessRunner.ProcessRunner["Service"]["run"],
  body: (input: {
    readonly root: string;
    readonly out: string;
    readonly write: (
      name: string,
      text: string,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
    readonly graphify: GraphifyContext.GraphifyContext["Service"];
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-graphify-status-" });
    const out = path.join(root, "graphify-out");
    yield* fs.makeDirectory(out, { recursive: true });
    const layer = GraphifyContext.layerWithoutRunner.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ProjectService.ProjectService, {
            getById: () => Effect.succeedSome({ ...project, workspaceRoot: root }),
          } as unknown as ProjectService.ProjectService["Service"]),
          Layer.succeed(ProcessRunner.ProcessRunner, { run }),
          NodeServices.layer,
        ),
      ),
    );
    const write = (name: string, text: string) => fs.writeFileString(path.join(out, name), text);
    return yield* Effect.gen(function* () {
      const graphify = yield* GraphifyContext.GraphifyContext;
      return yield* body({ root, out, write, graphify });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer));

const idleRun: ProcessRunner.ProcessRunner["Service"]["run"] = () => Effect.never;

it.effect("status is missing without graph.json", () =>
  withGraphRoot(idleRun, ({ graphify }) =>
    Effect.gen(function* () {
      const status = yield* graphify.status({ projectId });
      assert.deepStrictEqual(status, { state: "missing", lastBuiltAt: null, lastInjection: null });
    }),
  ),
);

it.effect("status is fresh when the last build log line exits 0", () =>
  withGraphRoot(idleRun, ({ write, graphify }) =>
    Effect.gen(function* () {
      yield* write("graph.json", "{}");
      yield* write(
        ".autoupdate.log",
        "=== 2026-12-17 01:00 exit 1\nnoise\n=== 2026-12-17 02:00 exit 0\n",
      );
      const status = yield* graphify.status({ projectId });
      assert.strictEqual(status.state, "fresh");
      assert.isString(status.lastBuiltAt);
    }),
  ),
);

it.effect("status is failed when the last build log line exits non-zero", () =>
  withGraphRoot(idleRun, ({ write, graphify }) =>
    Effect.gen(function* () {
      yield* write("graph.json", "{}");
      yield* write(".autoupdate.log", "=== 2026-12-17 01:00 exit 0\n=== 2026-12-17 02:00 exit 1\n");
      assert.strictEqual((yield* graphify.status({ projectId })).state, "failed");
    }),
  ),
);

it.effect("status reads only the last 4 KB of the build log", () =>
  withGraphRoot(idleRun, ({ write, graphify }) =>
    Effect.gen(function* () {
      yield* write("graph.json", "{}");
      yield* write(
        ".autoupdate.log",
        `=== 2026-12-17 01:00 exit 1\n${"noise line\n".repeat(2000)}`,
      );
      assert.strictEqual((yield* graphify.status({ projectId })).state, "fresh");
      yield* write(
        ".autoupdate.log",
        `${"noise line\n".repeat(2000)}=== 2026-12-17 02:00 exit 2\n`,
      );
      assert.strictEqual((yield* graphify.status({ projectId })).state, "failed");
    }),
  ),
);

const BASE_SECONDS = 1_800_000_000;
const atSeconds = (offset: number) => BASE_SECONDS + offset;

it.effect("status ignores an autoupdate lock older than 3 hours", () =>
  withGraphRoot(idleRun, ({ out, write, graphify }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* write("graph.json", "{}");
      yield* write(".autoupdate.lock", "");
      yield* fs.utimes(path.join(out, ".autoupdate.lock"), BASE_SECONDS, BASE_SECONDS);
      yield* TestClock.setTime((BASE_SECONDS + 2 * 60 * 60) * 1000);
      assert.strictEqual((yield* graphify.status({ projectId })).state, "rebuilding");
      yield* TestClock.setTime((BASE_SECONDS + 4 * 60 * 60) * 1000);
      assert.strictEqual((yield* graphify.status({ projectId })).state, "fresh");
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

const failedOutput = {
  ...runOutput(""),
  code: 1 as ProcessRunner.ProcessRunOutput["code"],
};

it.effect("a failed rebuild keeps status failed until a newer graph or good build log", () =>
  Effect.gen(function* () {
    const ran = yield* Deferred.make<void>();
    yield* withGraphRoot(
      () => Deferred.succeed(ran, undefined).pipe(Effect.as(failedOutput)),
      ({ out, write, graphify }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const graph = path.join(out, "graph.json");
          yield* write("graph.json", "{}");
          yield* fs.utimes(graph, atSeconds(0), atSeconds(0));
          yield* TestClock.setTime(atSeconds(100) * 1000);
          yield* graphify.rebuild({ projectId });
          yield* Deferred.await(ran);
          yield* Effect.yieldNow;
          assert.strictEqual((yield* graphify.status({ projectId })).state, "failed");

          const log = path.join(out, ".autoupdate.log");
          yield* write(".autoupdate.log", "=== 2026-12-17 02:00 exit 0\n");
          yield* fs.utimes(log, atSeconds(200), atSeconds(200));
          assert.strictEqual((yield* graphify.status({ projectId })).state, "fresh");

          yield* fs.remove(log);
          assert.strictEqual((yield* graphify.status({ projectId })).state, "failed");

          yield* fs.utimes(graph, atSeconds(300), atSeconds(300));
          assert.strictEqual((yield* graphify.status({ projectId })).state, "fresh");
        }).pipe(Effect.provide(NodeServices.layer)),
    );
  }),
);

it.effect("two rebuild calls start one graphify run", () =>
  withGraphRoot(
    () => {
      runs.count += 1;
      return Effect.never;
    },
    ({ graphify }) =>
      Effect.gen(function* () {
        yield* Effect.all([graphify.rebuild({ projectId }), graphify.rebuild({ projectId })], {
          concurrency: "unbounded",
        });
        yield* Effect.yieldNow;
        assert.strictEqual(runs.count, 1);
      }),
  ),
);

it.effect("status is rebuilding while the autoupdate lock exists", () =>
  withGraphRoot(idleRun, ({ write, graphify }) =>
    Effect.gen(function* () {
      yield* write("graph.json", "{}");
      yield* write(".autoupdate.lock", "");
      assert.strictEqual((yield* graphify.status({ projectId })).state, "rebuilding");
    }),
  ),
);

it.effect("status is noCli after a turn found no graphify on PATH", () =>
  withGraphRoot(
    () =>
      Effect.fail(
        new ProcessRunner.ProcessSpawnError({
          command: "graphify",
          argumentCount: 0,
          cause: new Error("ENOENT"),
        }),
      ),
    ({ write, graphify }) =>
      Effect.gen(function* () {
        yield* write("graph.json", "{}");
        yield* graphify.turnContext({ projectId, threadId, query: "q" });
        assert.strictEqual((yield* graphify.status({ projectId })).state, "noCli");
      }),
  ),
);

it.effect("status reports the thread's last injection", () =>
  withGraphRoot(
    () => Effect.succeed(runOutput("node A -> node B")),
    ({ write, graphify }) =>
      Effect.gen(function* () {
        yield* write("graph.json", "{}");
        yield* graphify.turnContext({ projectId, threadId, query: "q" });
        const status = yield* graphify.status({ projectId, threadId });
        assert.isAbove(status.lastInjection?.tokens ?? 0, 0);
        assert.strictEqual((yield* graphify.status({ projectId })).lastInjection, null);
      }),
  ),
);

it.effect("rebuild returns at once, runs `graphify update <root>` and reports rebuilding", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<ReadonlyArray<string>>();
    yield* withGraphRoot(
      (input) =>
        Deferred.succeed(started, [input.command, ...input.args]).pipe(
          Effect.andThen(Effect.never),
        ),
      ({ root, graphify }) =>
        Effect.gen(function* () {
          yield* graphify.rebuild({ projectId });
          assert.deepStrictEqual(yield* Deferred.await(started), ["graphify", "update", root]);
          assert.strictEqual((yield* graphify.status({ projectId })).state, "rebuilding");
        }),
    );
  }),
);

it.effect("lastInjection clears when a later turn injects nothing", () =>
  Effect.gen(function* () {
    const graphify = yield* GraphifyContext.GraphifyContext;
    yield* turnContext();
    assert.isNotNull(yield* graphify.lastInjection(threadId));
    yield* turnContext("   ");
    assert.strictEqual(yield* graphify.lastInjection(threadId), null);
  }).pipe(
    Effect.provide(
      layerFor({
        hasGraph: true,
        run: (input) =>
          Effect.succeed(runOutput(input.args[1]?.trim() === "" ? "" : "node A -> node B")),
      }),
    ),
  ),
);

it.effect("turnContext skips graphify for 10 minutes after a timeout", () =>
  Effect.gen(function* () {
    const graphify = yield* GraphifyContext.GraphifyContext;
    const fiber = yield* Effect.forkChild(turnContext());
    yield* TestClock.adjust("5 seconds");
    assert.strictEqual(yield* Fiber.join(fiber), null);
    assert.strictEqual(runs.count, 1);
    assert.isTrue(yield* graphify.isSlow(projectId));

    yield* TestClock.adjust("9 minutes");
    assert.strictEqual(yield* turnContext(), null);
    assert.strictEqual(runs.count, 1);

    yield* TestClock.adjust("1 minute");
    assert.isFalse(yield* graphify.isSlow(projectId));
    const retry = yield* Effect.forkChild(turnContext());
    yield* TestClock.adjust("5 seconds");
    assert.strictEqual(yield* Fiber.join(retry), null);
    assert.strictEqual(runs.count, 2);
  }).pipe(
    Effect.provide(
      layerFor({
        hasGraph: true,
        run: () => {
          runs.count += 1;
          return Effect.never;
        },
      }),
    ),
  ),
);

it.effect("status is slow after a turn query times out", () =>
  withGraphRoot(idleRun, ({ write, graphify }) =>
    Effect.gen(function* () {
      yield* write("graph.json", "{}");
      const fiber = yield* Effect.forkChild(
        graphify.turnContext({ projectId, threadId, query: "q" }),
      );
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(yield* Fiber.join(fiber), null);
      assert.strictEqual((yield* graphify.status({ projectId })).state, "slow");
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual((yield* graphify.status({ projectId })).state, "fresh");
    }),
  ),
);

it.effect("turnContext sends a single-line query of at most 1500 chars", () =>
  Effect.gen(function* () {
    yield* turnContext(`first line\r\nsecond line\n${"x".repeat(3000)}`);
    const sent = queries[0];
    assert.isString(sent);
    assert.lengthOf(sent!, 1500);
    assert.isFalse(/[\r\n]/.test(sent!));
    assert.isTrue(sent!.startsWith("first line second line "));
  }).pipe(
    Effect.provide(
      layerFor({
        hasGraph: true,
        run: (input) => {
          queries.push(input.args[1] ?? "");
          return Effect.succeed(runOutput("node A"));
        },
      }),
    ),
  ),
);
