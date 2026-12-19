import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ThreadRuntimeSummary } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeRawThreadShell, makeThreadShellFixture } from "../../test-fixtures";
import {
  buildWatchSnapshot,
  nextWatchSnoozeWakeMs,
  WATCH_SNAPSHOT_MAX_THREADS,
  watchReplyToOutboxMessage,
} from "./watchSnapshot";

const environmentId = EnvironmentId.make("environment-test");
const projectId = ProjectId.make("project-test");
const now = "2026-12-04T09:00:00.000Z";

const project = {
  environmentId,
  id: projectId,
  title: "t3code",
} as unknown as EnvironmentProject;

function runtime(status: ThreadRuntimeSummary["status"]): ThreadRuntimeSummary {
  return {
    status,
    activeRunId: status === "running" ? RunId.make("run") : null,
  } as ThreadRuntimeSummary;
}

function thread(id: string, overrides: Parameters<typeof makeThreadShellFixture>[0] = {}) {
  return makeThreadShellFixture({
    environmentId,
    id: ThreadId.make(id),
    projectId,
    title: id,
    updatedAt: "2026-12-04T08:00:00.000Z",
    ...overrides,
  });
}

describe("buildWatchSnapshot", () => {
  it("lists threads that need the user before running and finished ones", () => {
    const snapshot = buildWatchSnapshot({
      threads: [
        thread("ready", { updatedAt: "2026-12-04T08:59:00.000Z" }),
        thread("working", { runtime: runtime("running") }),
        thread("approval", { hasPendingApprovals: true }),
        thread("failed", { runtime: runtime("failed") }),
      ],
      projects: [project],
      now,
    });

    expect(snapshot.threads.map((row) => [row.threadId, row.status])).toEqual([
      ["approval", "approval"],
      ["failed", "failed"],
      ["working", "working"],
      ["ready", "ready"],
    ]);
    expect(snapshot.threads[0]).toMatchObject({ environmentId, projectTitle: "t3code" });
  });

  it("leaves out archived, settled, snoozed and subagent threads", () => {
    const snapshot = buildWatchSnapshot({
      threads: [
        thread("archived", { archivedAt: now }),
        thread("settled", { settledOverride: "settled" }),
        thread("snoozed", { snoozedUntil: "2026-12-05T00:00:00.000Z" }),
        thread("subagent", {
          lineage: {
            rootThreadId: ThreadId.make("root"),
            parentThreadId: ThreadId.make("root"),
            relationshipToParent: "subagent",
          },
        }),
        thread("woke", { snoozedUntil: "2026-12-04T08:30:00.000Z" }),
      ],
      projects: [project],
      now,
    });

    expect(snapshot.threads.map((row) => row.threadId)).toEqual(["woke"]);
  });

  it("caps the list and trims long message previews", () => {
    const longText = `${"word ".repeat(200)}end`;
    const threads = Array.from({ length: WATCH_SNAPSHOT_MAX_THREADS + 5 }, (_, index) => {
      const base = thread(`thread-${index}`);
      return {
        ...base,
        source: makeRawThreadShell({
          latestVisibleMessage: {
            id: MessageId.make(`message-${index}`),
            role: "assistant",
            text: longText,
            updatedAt: DateTime.makeUnsafe(now),
          },
        }),
      };
    });

    const snapshot = buildWatchSnapshot({ threads, projects: [], now });

    expect(snapshot.threads).toHaveLength(WATCH_SNAPSHOT_MAX_THREADS);
    const preview = snapshot.threads[0]?.preview;
    expect(preview?.role).toBe("assistant");
    expect(Array.from(preview?.text ?? "").length).toBeLessThanOrEqual(280);
    expect(preview?.text.endsWith("…")).toBe(true);
    expect(snapshot.threads[0]?.projectTitle).toBe("");
  });

  it("never cuts a preview inside an emoji", () => {
    const base = thread("emoji");
    const snapshot = buildWatchSnapshot({
      threads: [
        {
          ...base,
          source: makeRawThreadShell({
            latestVisibleMessage: {
              id: MessageId.make("message-emoji"),
              role: "assistant",
              text: `${"a".repeat(278)}🚀!!`,
              updatedAt: DateTime.makeUnsafe(now),
            },
          }),
        },
      ],
      projects: [],
      now,
    });

    const text = snapshot.threads[0]?.preview?.text ?? "";
    expect(text).toBe(`${"a".repeat(278)}🚀…`);
  });
});

describe("nextWatchSnoozeWakeMs", () => {
  it("finds the earliest future wake among unarchived threads", () => {
    const threads = [
      thread("later", { snoozedUntil: "2026-12-04T12:00:00.000Z" }),
      thread("sooner", { snoozedUntil: "2026-12-04T10:00:00.000Z" }),
      thread("past", { snoozedUntil: "2026-12-04T08:00:00.000Z" }),
      thread("archived", { snoozedUntil: "2026-12-04T09:30:00.000Z", archivedAt: now }),
      thread("awake"),
    ];
    expect(nextWatchSnoozeWakeMs(threads, Date.parse(now))).toBe(
      Date.parse("2026-12-04T10:00:00.000Z"),
    );
    expect(nextWatchSnoozeWakeMs([thread("awake")], Date.parse(now))).toBeNull();
  });
});

describe("watchReplyToOutboxMessage", () => {
  it("queues a dictated reply on its thread with ids derived from the watch", () => {
    expect(
      watchReplyToOutboxMessage(
        { id: "abc", environmentId: "environment-test", threadId: "thread-1", text: "  ship it " },
        now,
      ),
    ).toEqual({
      environmentId,
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("watch-abc"),
      commandId: "watch-abc",
      text: "ship it",
      attachments: [],
      dispatchMode: "queue",
      createdAt: now,
    });
  });

  it("drops empty or malformed replies", () => {
    expect(
      watchReplyToOutboxMessage(
        { id: "abc", environmentId: "environment-test", threadId: "thread-1", text: "   " },
        now,
      ),
    ).toBeNull();
    expect(watchReplyToOutboxMessage({ id: "abc", text: "hi" }, now)).toBeNull();
    expect(watchReplyToOutboxMessage("hi", now)).toBeNull();
  });
});
