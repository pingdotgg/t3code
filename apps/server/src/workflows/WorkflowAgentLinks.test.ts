import { EnvironmentId, OrchestratorMcpFailure } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as WorkflowAgentLinks from "./WorkflowAgentLinks.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import { settleTurn } from "./workflowAgent.ts";

const isFailure = Schema.is(OrchestratorMcpFailure);

interface Call {
  readonly environmentId: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly runtimeMode: string;
}

const TIMESTAMP = "2026-07-01T00:00:00.000Z";

const unexpectedPeerLink = (method: string) => () =>
  Effect.die(new Error(`Unexpected call to PeerLinks.${method}`));

const peerLinksLayer = (disabled?: string) =>
  Layer.succeed(
    PeerLinks.PeerLinks,
    PeerLinks.PeerLinks.of({
      disabled,
      link: unexpectedPeerLink("link"),
      linkUnlessLinked: unexpectedPeerLink("linkUnlessLinked"),
      list: Effect.die(new Error("Unexpected call to PeerLinks.list")),
      names: Effect.die(new Error("Unexpected call to PeerLinks.names")),
      get: unexpectedPeerLink("get"),
      unlink: unexpectedPeerLink("unlink"),
      resolve: unexpectedPeerLink("resolve"),
      recordOutcome: unexpectedPeerLink("recordOutcome"),
      recordExpiry: unexpectedPeerLink("recordExpiry"),
    }),
  );

const decodeAnswer = <S extends Schema.Decoder<unknown>>(schema: S, value: unknown) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(Effect.orDie);

const LATE = Symbol("late");
/** An answer that arrives after `ms`. */
const late = (ms: number, answer: unknown) => ({ [LATE]: { ms, answer } });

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
            const next = left.get(input.tool)?.shift();
            const { ms, answer } =
              typeof next === "object" && next !== null && LATE in next
                ? (next[LATE] as { readonly ms: number; readonly answer: unknown })
                : { ms: 0, answer: next };
            const reply = isFailure(answer)
              ? Effect.fail(answer)
              : decodeAnswer(input.success, answer);
            return ms === 0 ? reply : Effect.delay(reply, Duration.millis(ms));
          }),
      }),
    ),
    peerLinksLayer(disabled),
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
const project = (id: string, workspaceRoot: string) => ({
  id,
  title: id,
  workspaceRoot,
  defaultModelSelection: null,
  scripts: [],
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  deletedAt: null,
});
const launched = {
  threadId: "thread-1",
  projectId: "p-app",
  modelSelection: { provider: "codex", instanceId: "codex", model: "gpt-5" },
  runId: "turn-1",
  status: "running",
};
const threadDetail = {
  threadId: "thread-1",
  projectId: "p-app",
  title: "fix: write",
  createdBy: "agent",
  creationSource: "mcp",
  status: "idle",
  latestRunId: "turn-1",
  activeRunId: null,
  providerInstanceId: "codex",
  model: "gpt-5",
  runtimeMode: "full-access",
  interactionMode: "default",
  linkedPullRequest: null,
  titleRegeneration: null,
  branch: null,
  worktreePath: null,
  parentThreadId: null,
  relationshipToParent: null,
  runCount: 1,
  itemCount: 0,
  pendingRequestCount: 0,
  archived: false,
  settled: false,
  settledAt: null,
  snoozed: false,
  snoozedUntil: null,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};
const threadRun = (runId: string, status: string, ordinal = 1) => ({
  runId,
  ordinal,
  status,
  providerInstanceId: "codex",
  model: "gpt-5",
  requestedAt: TIMESTAMP,
  startedAt: TIMESTAMP,
  completedAt: null,
});
const readPage = (overrides: {
  readonly recentRuns?: ReadonlyArray<ReturnType<typeof threadRun>>;
  readonly items?: ReadonlyArray<ReturnType<typeof assistant>>;
  readonly nextPosition?: number | null;
}) => ({
  thread: threadDetail,
  recentRuns: overrides.recentRuns ?? [],
  items: overrides.items ?? [],
  hasMore: false,
  nextPosition:
    overrides.nextPosition === undefined
      ? (overrides.items?.at(-1)?.position ?? null)
      : overrides.nextPosition,
});
const run = (status: string) => readPage({ recentRuns: [threadRun("turn-1", status)] });
const waited = { threadId: "thread-1", runId: "turn-1", status: "idle" };

const timelineItem = (
  position: number,
  runId: string,
  type: string,
  text: string | null,
  overrides: {
    readonly itemId?: string;
    readonly textTruncated?: boolean;
    readonly nextTextOffset?: number | null;
  } = {},
) => ({
  position,
  visibility: "local",
  sourceThreadId: "thread-1",
  itemId: overrides.itemId ?? `item-${position}`,
  runId,
  messageId: null,
  createdBy: "agent",
  creationSource: "provider",
  type,
  status: "completed",
  title: null,
  text,
  textTruncated: overrides.textTruncated ?? false,
  ...(overrides.nextTextOffset === undefined ? {} : { nextTextOffset: overrides.nextTextOffset }),
  updatedAt: TIMESTAMP,
});

const assistant = (
  position: number,
  runId: string,
  text: string,
  overrides: {
    readonly itemId?: string;
    readonly textTruncated?: boolean;
    readonly nextTextOffset?: number | null;
  } = {},
) => timelineItem(position, runId, "assistant_message", text, overrides);

it.effect("starts a thread there by the project's folder, with the step's key as the request", () =>
  Effect.gen(function* () {
    const there = peer({
      t3_project_list: [
        { projects: [project("p-other", "/work/other")], nextCursor: 1 },
        { projects: [project("p-app", "/work/app")], nextCursor: null },
      ],
      t3_thread_launch: [launched],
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
    for (const [projectPath, title] of [
      [input.project, "app"],
      ["/work/team\\api", "team\\api"],
      ["C:\\work\\app", "app"],
    ] as const) {
      const there = peer({
        t3_project_list: [{ projects: [], nextCursor: null }],
        t3_project_create: [project("p-new", projectPath)],
        t3_thread_launch: [launched],
      });
      yield* Effect.provide(
        Effect.flatMap(WorkflowAgentLinks.make, (links) =>
          links.start(
            { ...input, project: projectPath },
            "env-b",
            "workflow:k",
            EnvironmentId.make("env-a"),
          ),
        ),
        there.layer,
      );
      assert.deepStrictEqual(
        there.calls.map((call) => [call.tool, call.arguments.projectId ?? call.arguments.title]),
        [
          ["t3_project_list", undefined],
          ["t3_project_create", title],
          ["t3_thread_launch", "p-new"],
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
      t3_thread_wait: [
        { ...waited, timedOut: true },
        new OrchestratorMcpFailure({ code: "orchestration_error", message: "unreachable" }),
        { ...waited, timedOut: false, output: { branch: "fix/1" } },
      ],
      t3_thread_read: [
        run("completed"),
        readPage({
          items: [
            assistant(0, "turn-0", "earlier"),
            assistant(1, "turn-1", "Done, ", {
              itemId: "item-9",
              textTruncated: true,
              nextTextOffset: 6,
            }),
          ],
          nextPosition: null,
        }),
        readPage({ items: [assistant(1, "turn-1", "pushed.", { itemId: "item-9" })] }),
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
    assert.equal(there.calls.filter((call) => call.tool === "t3_thread_wait").length, 3);
  }),
);

it.effect("a restarted turn there gives the result of the turn that continued it", () =>
  Effect.gen(function* () {
    for (const newer of [0, 50]) {
      const history = [
        ...Array.from({ length: newer }, (_, index) =>
          threadRun(`newer-${index}`, "completed", index + 3),
        ),
        threadRun("turn-2", "completed", 2),
        threadRun("turn-1", "interrupted", 1),
      ];
      const there = peer({
        t3_thread_wait: [
          { ...waited, runId: "turn-2", status: "completed", timedOut: false, output: { pr: 7 } },
        ],
        t3_thread_read: [
          readPage({ recentRuns: history.slice(0, 50) }),
          readPage({ items: [assistant(3, "turn-2", "Done, pushed.")] }),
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
      t3_thread_wait: [{ ...waited, timedOut: false }],
      t3_thread_read: [run("interrupted"), readPage({})],
      t3_thread_interrupt: [{ threadId: "thread-1", runId: "turn-1", status: "interrupted" }],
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
      t3_thread_wait: [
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

it.effect("a failed or stopped turn there includes its error reason and last reply lines", () =>
  Effect.gen(function* () {
    const failed = peer({
      t3_thread_wait: [{ ...waited, status: "failed", timedOut: false }],
      t3_thread_read: [
        run("failed"),
        readPage({
          items: [
            assistant(0, "turn-0", "older turn text"),
            assistant(1, "turn-1", "Line 1\nLine 2", { textTruncated: true, nextTextOffset: 13 }),
            timelineItem(2, "turn-1", "error", "Provider process exited with code 1"),
          ],
        }),
        readPage({ items: [assistant(1, "turn-1", "\nLine 3\nLine 4")] }),
      ],
    });
    const failedResult = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b"),
      ),
      failed.layer,
    );
    assert.deepStrictEqual(failedResult, {
      ending: "failed",
      detail: "failed: Provider process exited with code 1 (last said: Line 2\nLine 3\nLine 4)",
      reply: "",
    });
    assert.equal(failed.calls.at(-1)?.arguments.textOffset, 13);

    const interrupted = peer({
      t3_thread_wait: [{ ...waited, status: "interrupted", timedOut: false }],
      t3_thread_read: [
        run("interrupted"),
        readPage({
          items: [timelineItem(1, "turn-1", "run_interrupt_result", "Stopped by user")],
        }),
      ],
    });
    const interruptedResult = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b"),
      ),
      interrupted.layer,
    );
    assert.deepStrictEqual(interruptedResult, {
      ending: "stopped",
      detail: "interrupted: Stopped by user",
      reply: "",
    });

    const detailReadFailed = peer({
      t3_thread_wait: [{ ...waited, status: "failed", timedOut: false }],
      t3_thread_read: [
        run("failed"),
        new OrchestratorMcpFailure({ code: "thread_not_found", message: "gone" }),
      ],
    });
    const fallbackResult = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b"),
      ),
      detailReadFailed.layer,
    );
    assert.deepStrictEqual(fallbackResult, { ending: "failed", detail: "failed", reply: "" });
  }),
);

it.effect("a failed turn there is reported at once when its activity cannot be read", () =>
  Effect.gen(function* () {
    const busy = new OrchestratorMcpFailure({ code: "orchestration_error", message: "busy" });
    const there = peer({
      t3_thread_wait: [{ ...waited, status: "failed", timedOut: false }],
      t3_thread_read: [run("failed"), busy, busy, busy, busy, busy, busy],
    });
    const startedAt = yield* Clock.currentTimeMillis;
    const result = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b"),
      ),
      there.layer,
    ).pipe(Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))));
    assert.deepStrictEqual(result, { ending: "failed", detail: "failed", reply: "" });
    assert.isAtMost((yield* Clock.currentTimeMillis) - startedAt, 3_000);
  }),
);

it.effect(
  "a failed turn found after the step's time is up is still failed, however slow its reason",
  () =>
    Effect.gen(function* () {
      const busy = new OrchestratorMcpFailure({ code: "orchestration_error", message: "busy" });
      const there = peer({
        t3_thread_interrupt: [{ threadId: "thread-1", runId: "turn-1", status: "failed" }],
        t3_thread_wait: [late(1_750, { ...waited, status: "failed", timedOut: false })],
        t3_thread_read: [late(1_750, run("failed")), busy, busy, busy, busy, busy, busy],
      });
      const agents = Effect.map(WorkflowAgentLinks.make, (links) =>
        WorkflowAgents.of({
          start: () => Effect.die(new Error("Unexpected start")),
          result: (turn, options) => links.result(turn, "env-b", options),
          interrupt: (thread, options) =>
            links.interrupt(thread.threadId, "env-b", thread.turnId, options),
        }),
      );
      const settled = yield* settleTurn({
        agent: {
          step: "write",
          turn: { threadId: "thread-1", turnId: "turn-1", environment: "env-b" },
          startedAt: -60_000,
          timeoutMs: 60_000,
          owesOutput: false,
          onFailure: "return",
        },
      }).pipe(
        Effect.provideServiceEffect(WorkflowAgents, agents),
        Effect.provide(there.layer),
        Effect.raceFirst(Effect.forever(TestClock.adjust("250 millis"))),
      );
      assert.deepStrictEqual(settled, {
        result: { ending: "failed", detail: "failed", reply: "" },
      });
    }),
);

it.effect("a turn that ended without its result is waited past until a later turn gives it", () =>
  Effect.gen(function* () {
    const there = peer({
      t3_thread_wait: [
        // The turn ended. The agent is waiting to be woken, and has submitted nothing.
        { ...waited, timedOut: false },
        // Quiet for five minutes, in 45 s pieces. A turn that woke in between is under way...
        ...Array.from({ length: 7 }, () => ({ ...waited, timedOut: true })),
        // ...so the wait starts over, and that turn submits.
        { ...waited, timedOut: false, output: { head: "abc" } },
      ],
      t3_thread_read: [
        run("completed"),
        readPage({ recentRuns: [threadRun("turn-2", "running", 2)] }),
        readPage({}),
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
    const waits = there.calls.filter((call) => call.tool === "t3_thread_wait");
    assert.isTrue(waits.slice(1).every((call) => call.arguments.untilOutput === true));
    assert.isTrue(waits.every((call) => Number(call.arguments.timeoutMs) <= 45_000));
  }),
);

it.effect("a thread that stays quiet gives the turn back without a result", () =>
  Effect.gen(function* () {
    const there = peer({
      t3_thread_wait: [
        { ...waited, timedOut: false },
        ...Array.from({ length: 7 }, () => ({ ...waited, timedOut: true })),
      ],
      t3_thread_read: [
        run("completed"),
        // Nothing has run since the turn the step knows.
        run("completed"),
        readPage({}),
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
        t3_thread_interrupt: [new OrchestratorMcpFailure({ code, message: code })],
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
