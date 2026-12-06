import { assert, describe, it } from "@effect/vitest";
import {
  type ContextAgentAttention,
  type ContextAgentBoardSnapshot,
  type ContextAgentBoardUpdate,
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { ContextAgentBoard } from "./ContextAgentBoard.ts";
import {
  attentionFor,
  boardWaits,
  ContextAgentGoalWatch,
  isUserSettle,
  layer,
  newWaits,
} from "./ContextAgentGoalWatch.ts";

const snapshot = (parts: Partial<ContextAgentBoardSnapshot> = {}): ContextAgentBoardSnapshot => ({
  sessionId: "session-1",
  goalInstanceId: "goal-1",
  agents: [],
  ...parts,
});

const decision = (requestId: string) => ({
  requestId,
  goalInstanceId: "goal-1",
  cardId: "c1",
  factsSeq: 1,
  factsChanged: false,
  question: { _tag: "RetryExhausted" as const, attempts: 3 },
  choices: ["requeue" as const, "stop" as const],
  askedAt: "2026-12-06T10:00:00.000Z",
});

const board = (
  status: "active" | "completed" | "failed",
  approvalCards: ReadonlyArray<string> = [],
) => ({
  goal: { statement: "Ship the parser", status },
  running: status === "active",
  paused: false,
  loop: "healthy" as const,
  plannerStalled: false,
  targetBranch: null,
  merge: null,
  outcomes: [],
  cards: approvalCards.map((id, index) => ({
    id,
    number: index + 1,
    title: id,
    status: "backlog" as const,
    held: false,
    approval: { review: null },
    failures: 0,
    stop: null,
    outcomes: [],
    dependsOn: [],
  })),
});

const call = (id: string) => ({
  id,
  subagentId: "card-c1-g1",
  toolName: "run_command",
  detail: "ls",
  reason: "Unsure.",
  askedBy: "review" as const,
  askedAt: "2026-12-06T10:00:00.000Z",
});

/** Folds snapshots as the watch does; what each one tells. */
const tellAll = (snapshots: ReadonlyArray<ContextAgentBoardSnapshot>) =>
  snapshots.reduce<{
    readonly seen: ReturnType<typeof newWaits>["seen"];
    readonly told: ReadonlyArray<ReadonlyArray<string>>;
  }>(
    ({ seen, told }, next) => {
      const step = newWaits(seen, boardWaits(next));
      return { seen: step.seen, told: [...told, step.fresh.map((wait) => wait.key)] };
    },
    { seen: {}, told: [] },
  ).told;

describe("context-agent Goal waits", () => {
  it("tells each new wait once, and nothing the board already showed when first read", () => {
    assert.deepEqual(
      tellAll([
        snapshot({ board: board("active", ["c9"]), decisions: [decision("r1")], approvals: [] }),
        // The same board read again, as after a reconnect.
        snapshot({ board: board("active", ["c9"]), decisions: [decision("r1")], approvals: [] }),
        snapshot({
          board: board("active", ["c9"]),
          decisions: [decision("r1"), decision("r2")],
          approvals: [call("a1")],
        }),
        // An answered decision that comes back is not told again.
        snapshot({ board: board("active"), decisions: [], approvals: [call("a1")] }),
        snapshot({ board: board("active"), decisions: [decision("r1")], approvals: [] }),
        snapshot({ board: board("completed"), decisions: [], approvals: [] }),
      ]),
      [[], [], ["decision:r2", "call:a1"], [], [], ["goal:goal-1:completed"]],
    );
  });

  it("takes a part read late as it stands, so a slow read does not tell old waits", () => {
    assert.deepEqual(
      tellAll([
        // An app older than decisions on the board, or a read that failed, leaves them out.
        snapshot({ board: board("active") }),
        snapshot({ board: board("active"), decisions: [decision("r1")] }),
        snapshot({ board: board("active"), decisions: [decision("r1"), decision("r2")] }),
      ]),
      [[], [], ["decision:r2"]],
    );
  });

  it("names waits that appeared together by the most pressing", () => {
    const shell = { id: ThreadId.make("thread"), title: "Parser" };
    assert.deepEqual(
      attentionFor(shell, [
        { key: "goal:goal-1:failed", reason: "failed" },
        { key: "call:a1", reason: "approval" },
      ]),
      {
        threadId: shell.id,
        threadTitle: "Parser",
        reason: "approval",
        key: "call:a1,goal:goal-1:failed",
      },
    );
    const { fresh } = newWaits(
      { goal: new Set() },
      boardWaits(snapshot({ board: board("failed") })),
    );
    assert.strictEqual(attentionFor(shell, fresh)?.reason, "failed");
    assert.isNull(attentionFor(shell, []));
  });
});

const at = DateTime.makeUnsafe(0);
const threadId = ThreadId.make("thread");

const contextAgentThread: OrchestrationV2ProviderThread = {
  id: ProviderThreadId.make("contextAgent:session-1"),
  driver: ProviderDriverKind.make("contextAgent"),
  providerInstanceId: ProviderInstanceId.make("contextAgent"),
  providerSessionId: null,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: ProviderDriverKind.make("contextAgent"),
    nativeId: "session-1",
    strength: "strong",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 1,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [],
  contextUsage: null,
  nativeMetadata: null,
  goal: null,
  createdAt: at,
  updatedAt: at,
};

/**
 * The watch over one context-agent thread with a Goal, `settled` as given, whose board the test
 * sends; what it dispatches and tells is kept.
 */
const watchOneThread = (settled: boolean) =>
  Effect.gen(function* () {
    const boards = yield* Queue.unbounded<ContextAgentBoardUpdate>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    /** Each time the watch starts or stops following the board. */
    const following = yield* Queue.unbounded<"started" | "stopped">();
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const shell = {
      id: threadId,
      title: "Ship the parser",
      providerInstanceId: ProviderInstanceId.make("contextAgent"),
      archivedAt: null,
      settledOverride: settled ? "settled" : null,
      goal: { objective: "Ship the parser", status: "active" },
    } as unknown as OrchestrationV2ThreadShell;
    const watchLayer = layer.pipe(
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 1,
              threads: [shell],
              archivedThreads: [],
            }),
          getThreadShell: () => Effect.succeed(shell),
          getThreadRecords: () =>
            Effect.succeed({ providerThreads: [contextAgentThread] } as never),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return {} as never;
            }),
          streamDomainEvents: Stream.fromQueue(events),
        }),
      ),
      Layer.provide(
        Layer.mock(ServerSettingsService.ServerSettingsService)({
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        }),
      ),
      Layer.provide(
        Layer.mock(ContextAgentBoard)({
          subscribe: () =>
            Stream.unwrap(
              Effect.as(Queue.offer(following, "started"), Stream.fromQueue(boards)),
            ).pipe(Stream.ensuring(Queue.offer(following, "stopped"))),
        }),
      ),
      Layer.provide(SecureRandom.layerWebCrypto),
    );
    return { boards, events, following, dispatched, watchLayer };
  });

/** Sends the board two snapshots: as first read, then with a new decision. */
const decisionAppears = (boards: Queue.Queue<ContextAgentBoardUpdate>) =>
  Effect.gen(function* () {
    yield* Queue.offer(boards, snapshot({ board: board("active"), decisions: [], approvals: [] }));
    yield* Queue.offer(
      boards,
      snapshot({ board: board("active"), decisions: [decision("r1")], approvals: [] }),
    );
  });

describe("context-agent Goal watch", () => {
  it.effect(
    "brings a settled thread back and tells clients once when its Goal needs the user",
    () =>
      Effect.gen(function* () {
        const { boards, dispatched, watchLayer } = yield* watchOneThread(true);
        yield* Effect.gen(function* () {
          const watch = yield* ContextAgentGoalWatch;
          const told = yield* Queue.unbounded<ContextAgentAttention>();
          yield* watch.attention.pipe(
            Stream.runForEach((attention) => Queue.offer(told, attention)),
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;
          yield* decisionAppears(boards);
          assert.deepEqual(yield* Queue.take(told), {
            threadId,
            threadTitle: "Ship the parser",
            reason: "decision",
            key: "decision:r1",
          });
          assert.strictEqual(dispatched.length, 1);
          assert.deepEqual(
            { ...dispatched[0], commandId: undefined },
            { type: "thread.unsettle", commandId: undefined, threadId, reason: "user" },
          );

          // The same decision read again, as after a reconnect, is neither told nor un-settled.
          yield* Queue.offer(
            boards,
            snapshot({ board: board("active"), decisions: [decision("r1")], approvals: [] }),
          );
          yield* Queue.offer(
            boards,
            snapshot({ board: board("completed"), decisions: [], approvals: [] }),
          );
          assert.strictEqual((yield* Queue.take(told)).reason, "completed");
          assert.strictEqual(dispatched.length, 2);
        }).pipe(Effect.provide(watchLayer), Effect.scoped);
      }),
  );

  it.effect("leaves a thread that is not settled where it is, and still tells", () =>
    Effect.gen(function* () {
      const { boards, dispatched, watchLayer } = yield* watchOneThread(false);
      yield* Effect.gen(function* () {
        const watch = yield* ContextAgentGoalWatch;
        const told = yield* Queue.unbounded<ContextAgentAttention>();
        yield* watch.attention.pipe(
          Stream.runForEach((attention) => Queue.offer(told, attention)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        yield* decisionAppears(boards);
        assert.strictEqual((yield* Queue.take(told)).key, "decision:r1");
        assert.deepEqual(dispatched, []);
      }).pipe(Effect.provide(watchLayer), Effect.scoped);
    }),
  );
});

/** A thread's settle, stamped `settledAt` and told at `occurredAt`. */
const settled = (settledAt: number, occurredAt: number) =>
  ({
    type: "thread.settled",
    id: "event",
    threadId,
    occurredAt: DateTime.makeUnsafe(occurredAt),
    payload: { settledAt: DateTime.makeUnsafe(settledAt) },
  }) as unknown as OrchestrationV2DomainEvent;

describe("context-agent Goal watch and settling", () => {
  it("tells the user's own settle from auto-settle by when it was stamped", () => {
    const now = Date.UTC(2026, 11, 7, 12);
    assert.isTrue(isUserSettle(settled(now, now)));
    // Auto-settle stamps when the thread went quiet, days before.
    assert.isFalse(isUserSettle(settled(now - 3 * 24 * 60 * 60 * 1_000, now)));
  });

  it.effect("stops following a thread the user settled, whose Goal stops with it", () =>
    Effect.gen(function* () {
      const { boards, events, following, dispatched, watchLayer } = yield* watchOneThread(true);
      yield* Effect.gen(function* () {
        const watch = yield* ContextAgentGoalWatch;
        const told = yield* Queue.unbounded<ContextAgentAttention>();
        yield* watch.attention.pipe(
          Stream.runForEach((attention) => Queue.offer(told, attention)),
          Effect.forkScoped,
        );
        assert.strictEqual(yield* Queue.take(following), "started");
        const now = Date.UTC(2026, 11, 7, 12);
        yield* Queue.offer(events, settled(now, now));
        assert.strictEqual(yield* Queue.take(following), "stopped");
        // Settling by hand stopped the Goal; nobody follows the board that says it failed.
        yield* Queue.offer(
          boards,
          snapshot({ board: board("failed"), decisions: [], approvals: [] }),
        );
        // Brought back, the thread is followed again from how its board stands.
        yield* Queue.offer(events, {
          ...settled(now, now),
          type: "thread.unsettled",
        } as unknown as OrchestrationV2DomainEvent);
        assert.strictEqual(yield* Queue.take(following), "started");
        yield* decisionAppears(boards);
        assert.strictEqual((yield* Queue.take(told)).key, "decision:r1");
        assert.strictEqual(dispatched.length, 1);
      }).pipe(Effect.provide(watchLayer), Effect.scoped);
    }),
  );
});
