import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  PluginCardError,
  ThreadId,
  type PluginCardErrorReason,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import { buildRunFeedRows, mapSendFailure, nextRequestId } from "./runScreen.logic";

const failedWith = (error: unknown) => AsyncResult.failure(Cause.fail(error));

describe("mapSendFailure", () => {
  const cardError = (reason: PluginCardErrorReason) => failedWith(new PluginCardError({ reason }));

  it.each([
    ["an interrupted send", AsyncResult.failure(Cause.interrupt()), "interrupted", "unconfirmed"],
    ["an unrecognised error", failedWith(new Error("socket closed")), "unknown", "unconfirmed"],
    ["a defect", AsyncResult.failure(Cause.die("boom")), "unknown", "unconfirmed"],
    [
      "a missing permission",
      failedWith(
        new EnvironmentAuthorizationError({
          message: "denied",
          requiredScope: AuthOrchestrationOperateScope,
        }),
      ),
      "no-permission",
      "rejected",
    ],
    ["run-closed", cardError("run-closed"), "run-closed", "rejected"],
    ["run-not-found", cardError("run-not-found"), "run-not-found", "rejected"],
    ["message-refused", cardError("message-refused"), "refused", "rejected"],
    ["steering-unavailable", cardError("steering-unavailable"), "steering-unavailable", "rejected"],
    ["unavailable", cardError("unavailable"), "steering-unavailable", "rejected"],
    ["dp-missing", cardError("dp-missing"), "dispatch", "rejected"],
    ["dp-incompatible", cardError("dp-incompatible"), "dispatch", "rejected"],
    ["dp-failed", cardError("dp-failed"), "dispatch", "rejected"],
    ["a card reason unrelated to sending", cardError("source-failed"), "unknown", "unconfirmed"],
  ] as const)("maps %s", (_name, result, failure, outcome) => {
    expect(mapSendFailure(result)).toEqual({ failure, outcome });
  });
});

const driverThread = ThreadId.make("driver-1");
const supervisorThread = ThreadId.make("supervisor-2");
const olderSupervisorThread = ThreadId.make("supervisor-1");
const otherThread = ThreadId.make("other-thread");

function userMessage(id: string, text: string, senderThreadId?: ThreadId): ThreadFeedEntry {
  return {
    type: "message",
    id,
    createdAt: "2026-11-28T12:00:00.000Z",
    message: {
      role: "user",
      text,
      ...(senderThreadId === undefined ? {} : { senderThreadId }),
    },
  } as unknown as ThreadFeedEntry;
}

function assistantMessage(id: string, text: string): ThreadFeedEntry {
  return {
    type: "message",
    id,
    createdAt: "2026-11-28T12:00:00.000Z",
    message: { role: "assistant", text },
  } as unknown as ThreadFeedEntry;
}

function workGroup(
  id: string,
  activities: ReadonlyArray<{
    readonly id: string;
    readonly summary: string;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
  }>,
): ThreadFeedEntry {
  return {
    type: "activity-group",
    id,
    createdAt: "2026-11-28T12:00:00.000Z",
    runId: null,
    activities: activities.map((activity) => ({
      id: activity.id,
      summary: activity.summary,
      icon: "command",
      projectedItem: {
        item: {
          startedAt: activity.startedAt === null ? null : DateTime.makeUnsafe(activity.startedAt),
          completedAt:
            activity.completedAt === null ? null : DateTime.makeUnsafe(activity.completedAt),
        },
      },
    })),
  } as unknown as ThreadFeedEntry;
}

const feedInput = {
  role: "driver",
  threadId: driverThread,
  entries: [],
  error: null,
  supervisorThreadIds: new Set([olderSupervisorThread, supervisorThread]),
  limit: 40,
} as const;

describe("buildRunFeedRows", () => {
  it("says the role has no session before anything else when its thread id is null", () => {
    expect(
      buildRunFeedRows({ ...feedInput, threadId: null, entries: null, error: "unreachable" }),
    ).toEqual({ kind: "no-session" });
  });

  it("shows loading while the detail is pending", () => {
    expect(buildRunFeedRows({ ...feedInput, entries: null })).toEqual({ kind: "loading" });
  });

  it("shows the read error instead of a stale or loading feed", () => {
    expect(
      buildRunFeedRows({ ...feedInput, entries: [userMessage("m1", "hi")], error: "offline" }),
    ).toEqual({ kind: "error", message: "offline" });
    expect(buildRunFeedRows({ ...feedInput, entries: null, error: "offline" })).toEqual({
      kind: "error",
      message: "offline",
    });
  });

  it("is empty for a thread without entries or with only blank messages", () => {
    expect(buildRunFeedRows(feedInput)).toEqual({ kind: "empty" });
    expect(
      buildRunFeedRows({
        ...feedInput,
        entries: [userMessage("m1", "   "), assistantMessage("m2", "\n")],
      }),
    ).toEqual({ kind: "empty" });
  });

  it("labels a driver-feed message sent by any supervisor incarnation", () => {
    const entries = [
      userMessage("m1", "Keep /v1/config until wave 3.", supervisorThread),
      userMessage("m2", "From an earlier supervisor.", olderSupervisorThread),
      userMessage("m3", "From another thread.", otherThread),
      userMessage("m4", "Typed by the person."),
      assistantMessage("m5", "Understood."),
      {
        type: "sent-message",
        id: "s1",
        createdAt: "2026-11-28T12:00:00.000Z",
        runId: null,
        text: "Told the driver.",
      } as ThreadFeedEntry,
      workGroup("g1", [
        {
          id: "a1",
          summary: "Ran go test",
          startedAt: "2026-11-28T12:00:00.000Z",
          completedAt: "2026-11-28T12:00:38.000Z",
        },
        {
          id: "a2",
          summary: "Editing cache.go",
          startedAt: "2026-11-28T12:00:40.000Z",
          completedAt: null,
        },
      ]),
    ];
    expect(buildRunFeedRows({ ...feedInput, entries })).toEqual({
      kind: "rows",
      hiddenCount: 0,
      rows: [
        { kind: "user", id: "m1", text: "Keep /v1/config until wave 3.", fromSupervisor: true },
        { kind: "user", id: "m2", text: "From an earlier supervisor.", fromSupervisor: true },
        { kind: "user", id: "m3", text: "From another thread.", fromSupervisor: false },
        { kind: "user", id: "m4", text: "Typed by the person.", fromSupervisor: false },
        { kind: "assistant", id: "m5", text: "Understood." },
        { kind: "user", id: "s1", text: "Told the driver.", fromSupervisor: false },
        { kind: "work", id: "a1", icon: "command", title: "Ran go test", durationMs: 38_000 },
        { kind: "work", id: "a2", icon: "command", title: "Editing cache.go", durationMs: null },
      ],
    });
  });

  it("never labels messages on the supervisor's own feed as from the supervisor", () => {
    expect(
      buildRunFeedRows({
        ...feedInput,
        role: "supervisor",
        threadId: supervisorThread,
        entries: [userMessage("m1", "Check in now.", supervisorThread)],
      }),
    ).toEqual({
      kind: "rows",
      hiddenCount: 0,
      rows: [{ kind: "user", id: "m1", text: "Check in now.", fromSupervisor: false }],
    });
  });

  it("keeps the newest `limit` rows and counts the earlier ones it hides", () => {
    const entries = ["m1", "m2", "m3", "m4", "m5"].map((id) => assistantMessage(id, id));
    const ids = (limit: number) => {
      const view = buildRunFeedRows({ ...feedInput, entries, limit });
      return view.kind === "rows"
        ? { ids: view.rows.map((row) => row.id), hiddenCount: view.hiddenCount }
        : view;
    };
    expect(ids(2)).toEqual({ ids: ["m4", "m5"], hiddenCount: 3 });
    expect(ids(4)).toEqual({ ids: ["m2", "m3", "m4", "m5"], hiddenCount: 1 });
    expect(ids(5)).toEqual({ ids: ["m1", "m2", "m3", "m4", "m5"], hiddenCount: 0 });
    expect(ids(6)).toEqual({ ids: ["m1", "m2", "m3", "m4", "m5"], hiddenCount: 0 });
  });

  it("counts every work step of a group toward the limit", () => {
    const view = buildRunFeedRows({
      ...feedInput,
      limit: 1,
      entries: [
        workGroup("g1", [
          { id: "a1", summary: "Read a", startedAt: null, completedAt: null },
          { id: "a2", summary: "Read b", startedAt: null, completedAt: null },
        ]),
      ],
    });
    expect(view).toEqual({
      kind: "rows",
      hiddenCount: 1,
      rows: [{ kind: "work", id: "a2", icon: "command", title: "Read b", durationMs: null }],
    });
  });
});

describe("nextRequestId", () => {
  const ids = (...values: string[]) => {
    const queue = [...values];
    return () => queue.shift() ?? "exhausted";
  };

  it("mints a new id for the first send of a draft", () => {
    expect(nextRequestId(null, "send", ids("first"))).toBe("first");
  });

  it("reuses the id when the same draft is sent again after an unconfirmed send", () => {
    const newId = ids("first", "second");
    const sent = nextRequestId(null, "send", newId);
    expect(nextRequestId(sent, "send", newId)).toBe("first");
  });

  it("drops the id when the draft or recipient is edited, so the next send is a new message", () => {
    const newId = ids("first", "second");
    const sent = nextRequestId(null, "send", newId);
    const edited = nextRequestId(sent, "edited");
    expect(edited).toBeNull();
    expect(nextRequestId(edited, "send", newId)).toBe("second");
  });

  it("drops the id once a send is confirmed", () => {
    const newId = ids("first", "second");
    const confirmed = nextRequestId(nextRequestId(null, "send", newId), "confirmed");
    expect(confirmed).toBeNull();
    expect(nextRequestId(confirmed, "send", newId)).toBe("second");
  });
});
