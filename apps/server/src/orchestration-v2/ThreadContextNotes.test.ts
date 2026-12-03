import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { threadContextNotes, type ThreadContextNoteReads } from "./ThreadContextNotes.ts";

const environmentId = EnvironmentId.make("environment:notes");
const projectId = ProjectId.make("project:notes");
const ownThreadId = ThreadId.make("thread:own");
const linkedThreadId = ThreadId.make("thread:linked");
const siblingThreadId = ThreadId.make("thread:sibling");
const NOW = Date.parse("2026-12-02T12:00:00.000Z");

const shell = (
  id: ThreadId,
  title: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell =>
  ({
    id,
    projectId,
    title,
    status: "running",
    activityRunStatus: "running",
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    pullRequests: [],
    goal: null,
    branch: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    latestRunId: null,
    archivedAt: null,
    deletedAt: null,
    updatedAt: DateTime.makeUnsafe(NOW),
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const shells = new Map([
  [
    linkedThreadId,
    shell(linkedThreadId, "Port the importer", {
      brief: {
        goal: "Importer runs on Postgres",
        next: "Rebase #41 onto main",
        status: "We are moving the importer to Postgres.\nOne rebase is left.",
        updatedAt: "2026-12-02T11:50:00.000Z",
      },
      // Its last turn began after the brief and ran to completion: the agent did not update it.
      status: "completed",
      latestRunStartedAt: DateTime.makeUnsafe(NOW - 5 * 60_000),
      latestRunCompletedAt: DateTime.makeUnsafe(NOW - 2 * 60_000),
    }),
  ],
  [
    siblingThreadId,
    shell(siblingThreadId, "Fix flaky sync test", {
      branch: "fix/flaky-sync",
      brief: {
        goal: "Sync test passes 100 runs",
        next: null,
        updatedAt: "2026-12-02T11:00:00.000Z",
      },
    }),
  ],
  [
    ownThreadId,
    shell(ownThreadId, "Own thread", {
      brief: {
        goal: "Finish the status work",
        next: null,
        status: "We are wiring the status through.\nNothing for you to do.",
        updatedAt: "2026-12-02T11:55:00.000Z",
      },
    }),
  ],
]);

const compactMessageId = MessageId.make("message:compact");
const pollMessageId = MessageId.make("message:poll");
const workMessageId = MessageId.make("message:work");
const messages = [
  { id: compactMessageId, role: "user" as const, text: "/compact", attachments: [] },
  { id: pollMessageId, role: "user" as const, text: "/bro where we at", attachments: [] },
  { id: workMessageId, role: "user" as const, text: "keep going", attachments: [] },
];

const reads: ThreadContextNoteReads<never> = {
  getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
  listAppOwnedChildThreadIds: () => Effect.succeed([]),
  getThreadRecords: (_threadId, _fields, filter) =>
    Effect.succeed({
      messages: messages.filter((message) => filter?.messageIds?.includes(message.id) ?? false),
      turnItems: [],
    } as never),
  getShellSnapshot: () =>
    Effect.succeed({
      schemaVersion: 1,
      snapshotSequence: 1,
      threads: [...shells.values()],
      archivedThreads: [],
    }),
};

const run = (ordinal: number, userMessageId: MessageId) =>
  ({
    ordinal,
    userMessageId,
    startedAt: DateTime.makeUnsafe(NOW - (10 - ordinal) * 60_000),
  }) as Pick<OrchestrationV2Run, "ordinal" | "startedAt" | "userMessageId">;

const notesFor = (input: {
  readonly ordinal: number;
  readonly runs?: ReadonlyArray<
    Pick<OrchestrationV2Run, "ordinal" | "startedAt" | "userMessageId">
  >;
  readonly text?: string;
  readonly parentThreadId?: ThreadId | null;
}) =>
  threadContextNotes(reads, {
    environmentId,
    thread: {
      id: ownThreadId,
      projectId,
      createdBy: "user",
      lineage: {
        parentThreadId: input.parentThreadId ?? null,
        relationshipToParent: input.parentThreadId ? "subagent" : null,
        rootThreadId: ownThreadId,
      },
    },
    run: { ordinal: input.ordinal },
    runs: input.runs ?? [],
    message: { text: input.text ?? "continue", records: [] },
    nowMs: NOW,
  });

describe("threadContextNotes", () => {
  it.effect("gives the agent a pasted thread link's state without a tool call", () =>
    Effect.gen(function* () {
      const link = formatThreadLink({ environmentId, threadId: linkedThreadId }, "importer");
      const notes = yield* notesFor({ ordinal: 3, text: `pick up from ${link} and finish it` });
      const linked = notes.find((note) => note.key === "t3_linked_threads");
      assert.isDefined(linked);
      assert.include(linked!.text, "Port the importer");
      assert.include(linked!.text, "Goal: Importer runs on Postgres");
      assert.include(linked!.text, "Next: Rebase #41 onto main");
      assert.include(linked!.text, "We are moving the importer to Postgres.\nOne rebase is left.");
      assert.include(linked!.text, "out of date: the agent finished a turn without updating it");
    }),
  );

  it.effect("restates the thread after /compact, also past a slash-command poll", () =>
    Effect.gen(function* () {
      const afterCompact = yield* notesFor({ ordinal: 2, runs: [run(1, compactMessageId)] });
      assert.include(
        afterCompact.find((note) => note.key === "t3_thread_state")?.text ?? "",
        "compacted at turn 1",
      );
      assert.include(
        afterCompact.find((note) => note.key === "t3_thread_state")?.text ?? "",
        "We are wiring the status through.",
      );
      const afterPoll = yield* notesFor({
        ordinal: 3,
        runs: [run(1, compactMessageId), run(2, pollMessageId)],
      });
      assert.isDefined(afterPoll.find((note) => note.key === "t3_thread_state"));
      const later = yield* notesFor({
        ordinal: 4,
        runs: [run(1, compactMessageId), run(2, pollMessageId), run(3, workMessageId)],
      });
      assert.isUndefined(later.find((note) => note.key === "t3_thread_state"));
    }),
  );

  it.effect("lists who owns what in the project when a top-level thread starts", () =>
    Effect.gen(function* () {
      const first = yield* notesFor({ ordinal: 1 });
      const registry = first.find((note) => note.key === "t3_project_threads")?.text ?? "";
      assert.include(registry, "Fix flaky sync test");
      assert.include(registry, "branch fix/flaky-sync");
      assert.include(registry, "goal: Sync test passes 100 runs");
      assert.include(registry, "brief 1h ago");
      assert.notInclude(registry, "Own thread");
      assert.isUndefined(
        (yield* notesFor({ ordinal: 2 })).find((note) => note.key === "t3_project_threads"),
      );
      assert.isUndefined(
        (yield* notesFor({ ordinal: 1, parentThreadId: linkedThreadId })).find(
          (note) => note.key === "t3_project_threads",
        ),
      );
    }),
  );
});
