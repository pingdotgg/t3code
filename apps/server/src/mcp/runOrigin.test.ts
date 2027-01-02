import { expect, it } from "@effect/vitest";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { evaluateSurfacePolicy } from "../surface/SurfacePolicy.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { liveThreadShell, threadsLayer } from "./McpToolAccess.testkit.ts";
import { hasPersonBehind } from "./runOrigin.ts";
import { resolveCallerContext } from "./toolkits/computer/handlers.ts";

/** A user-role message in a run, or an agent's answer to a question the run asked. */
type Said = { readonly at: number; readonly rewrittenAt?: number } & (
  | { readonly answerFrom: string }
  | Partial<Pick<OrchestrationV2ConversationMessage, "createdBy" | "creationSource">>
) & { readonly [field: string]: unknown };

interface FakeRun {
  readonly start: number;
  readonly said: ReadonlyArray<Said>;
}

const time = (minute: number) => DateTime.makeUnsafe(minute * 60_000);
const runId = (threadId: string, ordinal: number) => RunId.make(`${threadId}:${ordinal}`);

const layerThreads = (
  threads: Readonly<
    Record<
      string,
      {
        readonly shell?: Partial<OrchestrationV2ThreadShell>;
        readonly runs: ReadonlyArray<FakeRun>;
      }
    >
  >,
  onRead: () => void = () => {},
) =>
  threadsLayer({
    getThreadShell: (threadId) =>
      Effect.sync(onRead).pipe(
        Effect.as(
          threads[threadId] === undefined
            ? null
            : { ...liveThreadShell(threadId), ...threads[threadId].shell },
        ),
      ),
    getThreadRecords: (threadId, _fields, filter) => {
      onRead();
      const runs = threads[threadId]!.runs.map((run, index) => ({
        ...run,
        threadId,
        id: runId(threadId, index + 1),
        ordinal: index + 1,
        startedAt: time(run.start),
        userMessageId: `${threadId}:${index + 1}:0`,
      }));
      const said = runs
        .filter((run) => filter?.messageRunIds?.includes(run.id))
        .flatMap((run) => run.said.map((entry, index) => ({ run, entry, index })));
      return Effect.succeed({
        runs: runs.filter((run) => filter?.runIds?.includes(run.id) ?? true),
        messages: said.flatMap(({ run, entry: { at, rewrittenAt, ...entry }, index }) =>
          "answerFrom" in entry
            ? []
            : [
                {
                  id: MessageId.make(`${run.userMessageId.slice(0, -1)}${index}`),
                  createdBy: "user",
                  creationSource: "web",
                  createdAt: time(at),
                  updatedAt: time(rewrittenAt ?? at),
                  ...entry,
                },
              ],
        ),
        turnItems: said.flatMap(({ run, entry }) =>
          "answerFrom" in entry
            ? [
                {
                  type: "user_input_request",
                  requestId: "question-1",
                  runId: run.id,
                  completedAt: time(entry.at),
                  answeredBy: { threadId: entry.answerFrom },
                },
              ]
            : [],
        ),
      } as never);
    },
  });

const scheduled = { scheduledTaskId: "task-1" };
const agent = (threadId: string) => ({
  createdBy: "agent" as const,
  creationSource: "mcp" as const,
  senderThreadId: ThreadId.make(threadId),
});
const notice = { createdBy: "agent" as const, creationSource: "server" as const, notification: {} };

const nightly = { runs: [{ start: 1, said: [{ at: 1, ...scheduled }] }] };
const chat = { runs: [{ start: 1, said: [{ at: 1 }] }] };
const workflow = { workflowRun: {} as never };
const linked = { linkOrigin: { sessionId: "laptop", label: "Laptop" } };

// Asks about the last run of `child`. Times are in minutes.
it.effect.each([
  { turn: "the user's own", child: chat, expected: true },
  { turn: "a scheduled task's", child: nightly, expected: false },
  {
    turn: "one a person's agent started",
    parent: chat,
    child: { runs: [{ start: 3, said: [{ at: 2, ...agent("parent") }] }] },
    expected: true,
  },
  {
    turn: "one a scheduled run started, two threads on",
    grandparent: nightly,
    parent: { runs: [{ start: 3, said: [{ at: 2, ...agent("grandparent") }] }] },
    child: { runs: [{ start: 5, said: [{ at: 4, ...agent("parent") }] }] },
    expected: false,
  },
  {
    turn: "one a workflow step started",
    parent: { ...chat, shell: workflow },
    child: { runs: [{ start: 3, said: [{ at: 2, ...agent("parent") }] }] },
    expected: false,
  },
  {
    turn: "one a linked environment's thread started",
    parent: { ...chat, shell: linked },
    child: { runs: [{ start: 3, said: [{ at: 2, ...agent("parent") }] }] },
    expected: false,
  },
  {
    turn: "one a linked environment's agent sent",
    child: {
      runs: [{ start: 1, said: [{ at: 1, createdBy: "agent" as const, linkedSender: {} }] }],
    },
    expected: false,
  },
  {
    turn: "one an outside MCP client sent",
    child: {
      runs: [
        {
          start: 1,
          said: [{ at: 1, createdBy: "agent" as const, creationSource: "mcp" as const }],
        },
      ],
    },
    expected: false,
  },
  {
    turn: "the user's, steered by a scheduled run",
    parent: nightly,
    child: { runs: [{ start: 2, said: [{ at: 2 }, { at: 3, ...agent("parent") }] }] },
    expected: false,
  },
  {
    turn: "a scheduled run's, steered by the user",
    parent: nightly,
    child: { runs: [{ start: 2, said: [{ at: 2, ...agent("parent") }, { at: 3 }] }] },
    expected: true,
  },
  {
    turn: "a message the sender's earlier, scheduled run sent",
    parent: { runs: [...nightly.runs, { start: 10, said: [{ at: 10 }] }] },
    child: { runs: [{ start: 12, said: [{ at: 2, ...agent("parent") }] }] },
    expected: false,
  },
  {
    turn: "the user's queued message, rewritten by a scheduled run",
    parent: { runs: [...chat.runs, { start: 5, said: [{ at: 5, ...scheduled }] }] },
    child: { runs: [{ start: 9, said: [{ at: 2, rewrittenAt: 6, ...agent("parent") }] }] },
    expected: false,
  },
  {
    turn: "the user's, whose question a scheduled run answered",
    parent: nightly,
    child: { runs: [{ start: 2, said: [{ at: 2 }, { at: 3, answerFrom: "parent" }] }] },
    expected: false,
  },
  {
    turn: "an answer a scheduled run gave in the user's name",
    parent: nightly,
    child: {
      runs: [
        {
          start: 4,
          said: [
            { at: 4, creationSource: "server" as const, id: "async-answer:question-1" },
            { at: 4, answerFrom: "parent" },
          ],
        },
      ],
    },
    expected: false,
  },
  // The row a live answer leaves, as linkOrigin.test.ts reads it back from the store.
  ...[
    { by: "the user's own agent", parent: chat, answer: [{ at: 3, answerFrom: "parent" }] },
    { by: "a scheduled run", parent: nightly, answer: [{ at: 3, answerFrom: "parent" }] },
    { by: "an outside client", parent: chat, answer: [] },
  ].map(({ by, parent, answer }) => ({
    turn: `the user's, whose waiting question ${by} answered`,
    parent,
    child: {
      runs: [
        {
          start: 2,
          said: [
            { at: 2 },
            {
              at: 3,
              id: "async-answer:question-1",
              createdBy: "agent" as const,
              creationSource: "mcp" as const,
            },
            ...answer,
          ],
        },
      ],
    },
    expected: by === "the user's own agent",
  })),
  {
    turn: "a notification after a scheduled run",
    child: { runs: [...nightly.runs, { start: 5, said: [{ at: 5, ...notice }] }] },
    expected: false,
  },
  {
    turn: "a notification after the user's turn",
    child: { runs: [...chat.runs, { start: 5, said: [{ at: 5, ...notice }] }] },
    expected: true,
  },
  {
    turn: "one a deleted thread's agent started",
    child: { runs: [{ start: 3, said: [{ at: 2, ...agent("gone") }] }] },
    expected: false,
  },
  {
    turn: "two threads' that only ever steered each other",
    parent: { runs: [{ start: 1, said: [{ at: 3, ...agent("child") }] }] },
    child: { runs: [{ start: 1, said: [{ at: 3, ...agent("parent") }] }] },
    expected: false,
  },
])("a person is behind $turn turn: $expected", ({ turn: _turn, expected, ...threads }) =>
  Effect.gen(function* () {
    const child = ThreadId.make("child");
    expect(yield* hasPersonBehind(child, runId(child, threads.child.runs.length))).toBe(expected);
  }).pipe(Effect.provide(layerThreads(threads as never))),
);

const range = (count: number) => Array.from({ length: count }, (_, index) => index);
const chain = Object.fromEntries(
  range(8).map((level) => [
    level === 0 ? "child" : `level-${level}`,
    {
      runs: [
        {
          start: 100 - level * 10,
          said:
            level === 7
              ? [{ at: 0 }]
              : range(10).map((index) => ({
                  at: 100 - level * 10 + index / 10,
                  ...agent(`level-${level + 1}`),
                })),
        },
      ],
    },
  ]),
);

it.effect.each([
  { turn: "the user's own", threads: { child: chat }, expected: true, most: 3 },
  {
    turn: "one of two agents that exchanged 50 messages",
    threads: {
      child: {
        runs: [{ start: 2, said: range(25).map((i) => ({ at: 2 + i * 2, ...agent("p") })) }],
      },
      p: {
        runs: [
          {
            start: 1,
            said: [{ at: 1 }, ...range(25).map((i) => ({ at: 3 + i * 2, ...agent("child") }))],
          },
        ],
      },
    },
    expected: true,
    most: 7,
  },
  { turn: "one eight threads deep", threads: chain, expected: true, most: 25 },
  {
    turn: "one that leads back through hundreds of notifications",
    threads: {
      child: {
        runs: [
          ...chat.runs,
          ...range(500).map((i) => ({ start: i + 2, said: [{ at: i + 2, ...notice }] })),
        ],
      },
    },
    expected: false,
    most: 201,
  },
])("reads little to judge $turn turn", ({ threads, expected, most }) => {
  let reads = 0;
  return Effect.gen(function* () {
    const child = ThreadId.make("child");
    const { runs } = (threads as Readonly<Record<string, typeof chat>>).child!;
    expect(yield* hasPersonBehind(child, runId(child, runs.length))).toBe(expected);
    expect(reads).toBeLessThanOrEqual(most);
  }).pipe(Effect.provide(layerThreads(threads as never, () => (reads += 1))));
});

const outsideClient = { createdBy: "agent" as const, creationSource: "mcp" as const };

// A full-access thread, where only a person's turn may use an app unasked.
it.effect.each([
  { turn: "the user's", threads: { child: chat }, decision: "allow" },
  {
    turn: "one the user's agent delegated",
    threads: {
      parent: chat,
      child: { runs: [{ start: 3, said: [{ at: 2, ...agent("parent") }] }] },
    },
    decision: "allow",
  },
  {
    turn: "one a scheduled run launched",
    threads: {
      parent: nightly,
      child: { runs: [{ start: 3, said: [{ at: 2, ...agent("parent") }] }] },
    },
    decision: "deny",
  },
  {
    turn: "the user's, steered by a workflow step",
    threads: {
      parent: { ...chat, shell: workflow },
      child: { runs: [{ start: 2, said: [{ at: 2 }, { at: 3, ...agent("parent") }] }] },
    },
    decision: "deny",
  },
  {
    turn: "one an outside client launched",
    threads: { child: { runs: [{ start: 1, said: [{ at: 1, ...outsideClient }] }] } },
    decision: "ask",
  },
  {
    turn: "one delegated from a thread an outside client steered",
    threads: {
      parent: { runs: [{ start: 1, said: [{ at: 1 }, { at: 2, ...outsideClient }] }] },
      child: { runs: [{ start: 4, said: [{ at: 3, ...agent("parent") }] }] },
    },
    decision: "ask",
  },
  {
    turn: "one an outside client and a scheduled run both steered",
    threads: {
      parent: nightly,
      child: {
        runs: [
          {
            start: 1,
            said: [
              { at: 1, ...outsideClient },
              { at: 2, ...agent("parent") },
            ],
          },
        ],
      },
    },
    decision: "deny",
  },
])("Computer Use in $turn turn: $decision", ({ threads, decision }) =>
  Effect.gen(function* () {
    const caller = yield* resolveCallerContext();
    expect(
      evaluateSurfacePolicy({
        ...caller,
        surface: "computer",
        target: "com.apple.Notes",
        tier: "act",
        grants: [],
      }).decision,
    ).toBe(decision);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment-1"),
      requestNamespace: "provider-session-1",
      thread: {
        threadId: ThreadId.make("child"),
        providerSessionId: "provider-session-1",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["preview"] as const),
      issuedAt: 1,
    }),
    Effect.provide(
      layerThreads(
        Object.fromEntries(
          Object.entries(threads).map(([id, thread]) => [
            id,
            {
              ...thread,
              shell: { activeRunId: runId(id, 1), ...("shell" in thread ? thread.shell : {}) },
            },
          ]),
        ) as never,
      ),
    ),
  ),
);
