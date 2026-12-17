import { assert, beforeEach, it } from "@effect/vitest";
import { ProjectId, ThreadId, type Project } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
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
