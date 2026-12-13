import { describe, expect, it } from "@effect/vitest";
import type { ApplicationStoredEvent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { makeShellChangeLog, shellReplayFromChanges } from "./ShellChangeLog.ts";
import {
  SHELL_EVENT_BATCH_SIZE,
  coalesceShellApplicationEvents,
  planShellResume,
  shouldPublishShellApplicationEvent,
  toShellApplicationEvent,
} from "./ShellStream.ts";

const threadEvent = (sequence: number, threadId: string, type: string, payload: object = {}) =>
  ({ sequence, commandId: null, event: { threadId, type, payload } }) as ApplicationStoredEvent;

const projectEvent = (sequence: number, projectId: string, type: string) =>
  ({ sequence, aggregateKind: "project", aggregateId: projectId, type }) as ApplicationStoredEvent;

const created = (sequence: number, threadId: string, subagent: boolean) =>
  threadEvent(sequence, threadId, "thread.created", {
    lineage: { relationshipToParent: subagent ? "subagent" : null },
  });

// A seeded generator keeps the history reproducible.
function random(seed: number) {
  let state = seed;
  return (count: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state % count;
  };
}

const THREAD_UPDATES: ReadonlyArray<readonly [string, object?]> = [
  ["message.updated"],
  ["node.updated"],
  ["provider-turn.updated"],
  ["turn-item.updated", { type: "command_execution" }],
  ["turn-item.updated", { type: "secret_request" }],
  ["run.updated"],
  ["thread.settled"],
  ["thread.pinned"],
  ["thread.deleted"],
];

describe("shellReplayFromChanges", () => {
  it("matches replaying and coalescing the events after any cursor", () => {
    const next = random(7);
    const events: Array<ApplicationStoredEvent> = [
      created(1, "parent", false),
      created(2, "child", true),
      created(3, "archived-child", true),
      projectEvent(4, "project:a", "project.created"),
    ];
    const lateChildAt = 1_500;
    for (let sequence = 5; sequence <= 3_000; sequence++) {
      if (sequence === lateChildAt) {
        events.push(created(sequence, "late-child", true));
        continue;
      }
      if (next(20) === 0) {
        events.push(
          projectEvent(
            sequence,
            next(2) === 0 ? "project:a" : "project:b",
            next(4) === 0 ? "project.deleted" : "project.meta-updated",
          ),
        );
        continue;
      }
      const threads = ["parent", "child", "archived-child"];
      if (sequence > lateChildAt) threads.push("late-child");
      const [type, payload] = THREAD_UPDATES[next(THREAD_UPDATES.length)]!;
      events.push(threadEvent(sequence, threads[next(threads.length)]!, type, payload));
    }
    const log = makeShellChangeLog();
    log.record(events);

    for (const active of [["child"], ["child", "late-child"]]) {
      for (const afterSequence of [0, 3, 4, 100, lateChildAt - 1, lateChildAt, 2_990, 3_000]) {
        const replayedIds = new Set(active);
        const expected = coalesceShellApplicationEvents(
          events
            .filter(
              (stored) =>
                stored.sequence > afterSequence &&
                shouldPublishShellApplicationEvent(stored, replayedIds),
            )
            .map(toShellApplicationEvent),
        );
        const loggedIds = new Set(active);
        const changes = log.changesAfter(afterSequence);
        expect(changes?.throughSequence).toBe(3_000);
        expect(shellReplayFromChanges(changes!.changes, afterSequence, loggedIds)).toEqual(
          expected,
        );
        // The live tail filters with the same set.
        expect(loggedIds).toEqual(replayedIds);
      }
    }
  });

  it("replays subagent transcript activity once the heartbeat interval elapses", () => {
    const baseMs = Date.parse("2026-12-02T12:00:00.000Z");
    const log = makeShellChangeLog();
    log.record([
      {
        sequence: 1,
        commandId: null,
        event: {
          threadId: "child",
          type: "thread.created",
          occurredAt: DateTime.makeUnsafe(baseMs),
          payload: { lineage: { relationshipToParent: "subagent" } },
        },
      } as ApplicationStoredEvent,
      {
        sequence: 2,
        commandId: null,
        event: {
          threadId: "child",
          type: "message.updated",
          occurredAt: DateTime.makeUnsafe(baseMs + 60_000),
          payload: {},
        },
      } as ApplicationStoredEvent,
      {
        sequence: 3,
        commandId: null,
        event: {
          threadId: "child",
          type: "message.updated",
          occurredAt: DateTime.makeUnsafe(baseMs + 3 * 60_000),
          payload: {},
        },
      } as ApplicationStoredEvent,
    ]);
    const changes = log.changesAfter(1)!;
    const replayed = shellReplayFromChanges(changes.changes, 1, new Set(["child"]));
    expect(replayed).toEqual([{ sequence: 3, event: { threadId: "child" } }]);
  });
});

describe("planShellResume", () => {
  const plan = (
    log: ReturnType<typeof makeShellChangeLog>,
    after: number,
    head: number,
    rawPayloadBytes = 0,
  ) =>
    planShellResume(
      {
        prunedThroughSequence: Effect.succeed(0),
        getReplayStats: () => Effect.succeed({ eventCount: head - after, rawPayloadBytes }),
        shellChangesAfter: (afterSequence) => Effect.sync(() => log.changesAfter(afterSequence)),
      },
      after,
      head,
    );

  it.effect("replays changed rows across short and long gaps with few keys", () =>
    Effect.gen(function* () {
      // A reconstructed 89-minute gap: mostly subagent transcript, over few chats.
      const log = makeShellChangeLog();
      const threadIds = Array.from({ length: 45 }, (_, index) =>
        index < 38 ? `child:${index}` : `thread:${index}`,
      );
      log.record(threadIds.map((threadId, index) => created(index + 1, threadId, index < 38)));
      const cursor = threadIds.length;
      const next = random(11);
      const events: Array<ApplicationStoredEvent> = [];
      for (let sequence = cursor + 1; sequence <= cursor + 66_998; sequence++) {
        const [type, payload] = THREAD_UPDATES[next(6)]!;
        events.push(threadEvent(sequence, threadIds[next(threadIds.length)]!, type, payload));
      }
      log.record(events);
      const head = cursor + 66_998;

      const resume = yield* plan(log, cursor, head);
      expect(resume.kind).toBe("changes");
      if (resume.kind !== "changes") return;
      expect(resume.throughSequence).toBe(head);
      expect(resume.changes).toHaveLength(45);

      const after = head - SHELL_EVENT_BATCH_SIZE;
      expect((yield* plan(log, after, head)).kind).toBe("changes");
      // Preserve parent updates across batch boundaries and commits the log has not seen.
      expect((yield* plan(log, after - 1, head)).kind).toBe("events");
      expect((yield* plan(log, after + 1, head + 1)).kind).toBe("events");
    }),
  );

  it.effect("takes a snapshot when the log cannot vouch for the cursor", () =>
    Effect.gen(function* () {
      const log = makeShellChangeLog(1_000);
      // Over the event replay's budget, so only the log can avoid a snapshot.
      const overBudget = (after: number, head: number) =>
        plan(log, after, head, Number.MAX_SAFE_INTEGER).pipe(Effect.map((resume) => resume.kind));
      expect(yield* overBudget(0, 10)).toBe("snapshot");

      // One more changed key than the cap: the oldest was evicted.
      log.record(
        Array.from({ length: 1_001 }, (_, index) =>
          threadEvent(index + 1, `thread:${index}`, "run.updated"),
        ),
      );
      expect(yield* overBudget(0, 1_001)).toBe("snapshot");
      expect(yield* overBudget(1, 1_001)).toBe("changes");
      // A commit the database holds and the log has not recorded.
      expect(yield* overBudget(1, 1_002)).toBe("snapshot");

      // A sequence the log never saw, and one it saw twice.
      log.record([threadEvent(1_003, "thread:0", "run.updated")]);
      expect(yield* overBudget(1_001, 1_003)).toBe("snapshot");
      expect(yield* overBudget(1_002, 1_003)).toBe("changes");
      log.record([threadEvent(1_003, "thread:1", "run.updated")]);
      expect(yield* overBudget(1_002, 1_003)).toBe("snapshot");

      // A cursor past the log's head.
      expect(yield* overBudget(1_004, 1_010)).toBe("snapshot");
    }),
  );
});
