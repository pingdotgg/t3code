import { EnvironmentId, TrimmedNonEmptyString } from "@t2code/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t2code/contracts/orchestratorMcp";
import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as WorkflowAgentLinks from "./WorkflowAgentLinks.ts";

const isFailure = Schema.is(OrchestratorMcpFailure);

interface Call {
  readonly environmentId: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly runtimeMode: string;
}

/** The other environment, played by the test: each tool answers from a list, in order. */
const peer = (answers: Record<string, ReadonlyArray<unknown>>, disabled?: string) => {
  const calls: Array<Call> = [];
  const left = new Map(Object.entries(answers).map(([tool, list]) => [tool, [...list]]));
  const layer = Layer.merge(
    Layer.succeed(
      PeerMcpClient.PeerMcpClient,
      PeerMcpClient.PeerMcpClient.of({
        call: (input) =>
          Effect.suspend(() => {
            calls.push({
              environmentId: input.environmentId,
              tool: input.tool,
              arguments: input.arguments,
              runtimeMode: input.limits.runtimeMode,
            });
            const answer = left.get(input.tool)?.shift();
            return isFailure(answer) ? Effect.fail(answer) : Effect.succeed(answer as never);
          }),
      }),
    ),
    Layer.mock(PeerLinks.PeerLinks)({ disabled }),
  );
  return { calls, layer };
};

const input = {
  key: "run-1/write/0",
  origin: { runId: "run-1", workflow: "fix", step: "write" },
  title: "fix: write",
  prompt: "Write the fix.",
  outputSchema: { type: "object" },
  model: undefined,
  project: "/work/app",
  environment: "env-b",
  thread: undefined,
};
const run = (status: string) => ({ recentRuns: [{ runId: "turn-1", status }], items: [] });
const waited = { threadId: "thread-1", runId: "turn-1", status: "idle" };

const assistant = (position: number, runId: string, text: string) => ({
  type: "assistant_message",
  itemId: `item-${position}`,
  position,
  runId,
  text,
  textTruncated: false,
});
const page = (
  items: ReadonlyArray<ReturnType<typeof assistant>>,
  earlierPosition?: number | null,
  hasMore = false,
) => ({
  recentRuns: [],
  items,
  earlierPosition,
  hasMore,
  nextPosition: items.at(-1)?.position ?? null,
});

it.effect("starts a thread there by the project's folder, with the step's key as the request", () =>
  Effect.gen(function* () {
    const there = peer({
      t2_project_list: [
        { projects: [{ id: "p-other", workspaceRoot: "/work/other" }], nextCursor: 1 },
        { projects: [{ id: "p-app", workspaceRoot: "/work/app" }], nextCursor: null },
      ],
      t2_thread_launch: [{ threadId: "thread-1", runId: "turn-1" }],
    });
    const options = {
      workspace: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
      runtimeMode: "auto-accept-edits",
    } as const;
    const [turn, continued] = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        Effect.all([
          links.start(
            { ...input, launch: options },
            "env-b",
            "workflow:k",
            EnvironmentId.make("env-a"),
          ),
          // A thread keeps how it started.
          links
            .start(
              { ...input, thread: "thread-1", launch: options },
              "env-b",
              "workflow:c",
              EnvironmentId.make("env-a"),
            )
            .pipe(Effect.flip),
        ]),
      ),
      there.layer,
    );
    assert.deepStrictEqual(turn, { threadId: "thread-1", turnId: "turn-1", environment: "env-b" });
    assert.include(continued.reason, "A continued `thread` keeps how it started");
    const launch = there.calls.at(-1);
    assert.deepStrictEqual(launch?.arguments, {
      projectId: "p-app",
      title: "fix: write",
      runtimeMode: "auto-accept-edits",
      workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
      message: "Write the fix.",
      outputSchema: { type: "object" },
      clientRequestId: "workflow:k",
      workflowRun: { environmentId: "env-a", runId: "run-1", workflow: "fix", step: "write" },
    });
    // The link's own access is the ceiling, not a mode narrower than it.
    assert.equal(launch?.runtimeMode, "full-access");
  }),
);

it.effect("registers a folder that is not a project there yet", () =>
  Effect.gen(function* () {
    for (const [project, title] of [
      [input.project, "app"],
      ["/work/team\\api", "team\\api"],
      ["C:\\work\\app", "app"],
    ]) {
      const there = peer({
        t2_project_list: [{ projects: [], nextCursor: null }],
        t2_project_create: [{ id: "p-new", workspaceRoot: project }],
        t2_thread_launch: [{ threadId: "thread-1", runId: "turn-1" }],
      });
      yield* Effect.provide(
        Effect.flatMap(WorkflowAgentLinks.make, (links) =>
          links.start({ ...input, project }, "env-b", "workflow:k", EnvironmentId.make("env-a")),
        ),
        there.layer,
      );
      assert.deepStrictEqual(
        there.calls.map((call) => [call.tool, call.arguments.projectId ?? call.arguments.title]),
        [
          ["t2_project_list", undefined],
          ["t2_project_create", title],
          ["t2_thread_launch", "p-new"],
        ],
      );
    }
  }),
);

it.effect("does not start anything while a policy turns links off", () =>
  Effect.gen(function* () {
    const there = peer({}, "Example Corp turned linked environments off.");
    const error = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.start(input, "env-b", "workflow:k", EnvironmentId.make("env-a")),
      ),
      there.layer,
    ).pipe(Effect.flip);
    assert.match(error.reason, /Example Corp/);
    assert.deepStrictEqual(there.calls, []);
  }),
);

it.effect("waits in pieces, rides out a dropped route, and returns the output and reply", () =>
  Effect.gen(function* () {
    const there = peer({
      t2_thread_wait: [
        { ...waited, timedOut: true },
        new OrchestratorMcpFailure({ code: "orchestration_error", message: "unreachable" }),
        { ...waited, timedOut: false, output: { branch: "fix/1" } },
      ],
      t2_thread_read: [
        run("completed"),
        {
          recentRuns: [],
          hasMore: false,
          nextPosition: null,
          items: [
            { type: "assistant_message", runId: "turn-0", text: "earlier", textTruncated: false },
            {
              type: "assistant_message",
              runId: "turn-1",
              itemId: "item-9",
              text: "Done, ",
              textTruncated: true,
              nextTextOffset: 6,
            },
          ],
        },
        { recentRuns: [], items: [{ text: "pushed.", textTruncated: false }] },
      ],
    });
    const result = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b"),
      ),
      there.layer,
    ).pipe(Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))));
    assert.deepStrictEqual(result, {
      ending: "completed",
      detail: "",
      reply: "Done, pushed.",
      output: { branch: "fix/1" },
    });
    assert.equal(there.calls.filter((call) => call.tool === "t2_thread_wait").length, 3);
  }),
);

it.effect("a restarted turn there gives the result of the turn that continued it", () =>
  Effect.gen(function* () {
    for (const newer of [0, 50]) {
      const history = [
        ...Array.from({ length: newer }, (_, index) => ({
          runId: `newer-${index}`,
          status: "completed",
        })),
        { runId: "turn-2", status: "completed" },
        { runId: "turn-1", status: "interrupted" },
      ];
      const there = peer({
        t2_thread_wait: [
          { ...waited, runId: "turn-2", status: "completed", timedOut: false, output: { pr: 7 } },
        ],
        t2_thread_read: [
          { recentRuns: history.slice(0, 50), items: [] },
          page([assistant(3, "turn-2", "Done, pushed.")]),
        ],
      });
      const result = yield* Effect.provide(
        Effect.flatMap(WorkflowAgentLinks.make, (links) =>
          links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b"),
        ),
        there.layer,
      );
      assert.deepStrictEqual(result, {
        ending: "completed",
        detail: "",
        reply: "Done, pushed.",
        output: { pr: 7 },
      });
    }
  }),
);

it.effect("a turn someone stopped there is stopped, and a refused link fails at once", () =>
  Effect.gen(function* () {
    const stopped = peer({
      t2_thread_wait: [{ ...waited, timedOut: false }],
      t2_thread_read: [run("interrupted")],
      t2_thread_interrupt: [{ threadId: "thread-1", runId: "turn-1", status: "interrupted" }],
    });
    const result = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b"),
      ),
      stopped.layer,
    );
    assert.deepStrictEqual(result, { ending: "stopped", detail: "interrupted", reply: "" });
    // Stopping names the step's turn, so a person's turn on that thread keeps going.
    yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.interrupt("thread-1", "env-b", "turn-1"),
      ),
      stopped.layer,
    );
    assert.deepInclude(stopped.calls.at(-1)?.arguments, { threadId: "thread-1", runId: "turn-1" });

    const revoked = peer({
      t2_thread_wait: [
        new OrchestratorMcpFailure({ code: "capability_denied", message: "link revoked" }),
      ],
    });
    const error = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b"),
      ),
      revoked.layer,
    ).pipe(Effect.flip);
    assert.match(error.reason, /link revoked/);
    assert.equal(revoked.calls.length, 1);
  }),
);

it.effect("a turn that ended without its result is waited past until a later turn gives it", () =>
  Effect.gen(function* () {
    const there = peer({
      t2_thread_wait: [
        // The turn ended. The agent is waiting to be woken, and has submitted nothing.
        { ...waited, timedOut: false },
        // Quiet for five minutes, in 45 s pieces. A turn that woke in between is under way...
        ...Array.from({ length: 7 }, () => ({ ...waited, timedOut: true })),
        // ...so the wait starts over, and that turn submits.
        { ...waited, timedOut: false, output: { head: "abc" } },
      ],
      t2_thread_read: [
        run("completed"),
        { recentRuns: [{ runId: "turn-2", status: "running" }], items: [] },
        { recentRuns: [], hasMore: false, nextPosition: null, items: [] },
      ],
    });
    const result = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b", {
          quiet: Duration.minutes(5),
        }),
      ),
      there.layer,
    ).pipe(Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))));
    assert.deepStrictEqual(result.output, { head: "abc" });
    const waits = there.calls.filter((call) => call.tool === "t2_thread_wait");
    assert.isTrue(waits.slice(1).every((call) => call.arguments.untilOutput === true));
    assert.isTrue(waits.every((call) => Number(call.arguments.timeoutMs) <= 45_000));
  }),
);

it.effect("a thread that stays quiet gives the turn back without a result", () =>
  Effect.gen(function* () {
    const there = peer({
      t2_thread_wait: [
        { ...waited, timedOut: false },
        ...Array.from({ length: 7 }, () => ({ ...waited, timedOut: true })),
      ],
      t2_thread_read: [
        run("completed"),
        // Nothing has run since the turn the step knows.
        run("completed"),
        { recentRuns: [], hasMore: false, nextPosition: null, items: [] },
      ],
    });
    const result = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b", {
          quiet: Duration.minutes(5),
        }),
      ),
      there.layer,
    ).pipe(Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))));
    assert.deepStrictEqual(result, { ending: "completed", detail: "", reply: "" });
  }),
);

it.effect("a cancellation stop asks once and distinguishes missing turns from link failures", () =>
  Effect.gen(function* () {
    const cases = [
      { code: "thread_not_found", ended: true, final: true },
      { code: "run_not_found", ended: true, final: true },
      { code: "capability_denied", ended: false, final: true },
      { code: "invalid_request", ended: false, final: true },
      { code: "orchestration_error", ended: false, final: false },
    ] as const;
    for (const { code, ended, final } of cases) {
      const there = peer({
        t2_thread_interrupt: [new OrchestratorMcpFailure({ code, message: code })],
      });
      const stop = Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.interrupt("thread-1", "env-b", "turn-1", { once: true }),
      ).pipe(Effect.provide(there.layer));
      if (ended) {
        assert.strictEqual(yield* stop, "ended");
      } else {
        assert.strictEqual((yield* Effect.flip(stop)).final, final);
      }
      assert.lengthOf(there.calls, 1);
    }
  }),
);
