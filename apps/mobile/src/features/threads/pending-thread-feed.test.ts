import { describe, expect, it } from "vite-plus/test";
import { CommandId, EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import {
  appendPendingThreadMessages,
  createPendingTurnAppender,
  createThreadFeedGrouping,
  selectPendingAcknowledgedMessages,
} from "./pending-thread-feed";

const pending = (id: string): QueuedThreadMessage => ({
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make(id),
  commandId: CommandId.make(id),
  text: id,
  attachments: [],
  createdAt: "2026-09-06T10:00:00.000Z",
});

describe("pending timeline messages", () => {
  it("keeps unchanged row identities while text streams and updates adjacent grouping", () => {
    const group = createThreadFeedGrouping();
    const [first, second, third] = appendPendingThreadMessages(
      [],
      [],
      [pending("first"), pending("second"), pending("third")],
    );
    if (first?.type !== "message" || second?.type !== "message" || third?.type !== "message") {
      throw new Error("Expected message rows");
    }
    const reply = {
      ...third,
      id: "reply",
      message: { ...third.message, role: "assistant" as const, text: "start" },
    };
    const initial = group([first, second, reply], {});
    const streamed = group(
      [first, second, { ...reply, message: { ...reply.message, text: "streamed" } }],
      {},
    );
    expect(streamed[0]).toBe(initial[0]);
    expect(streamed[1]).toBe(initial[1]);
    expect(streamed[2]).not.toBe(initial[2]);
    const appended = group([first, second, third, reply], {});
    expect(appended[0]).toBe(initial[0]);
    expect(appended[1]).not.toBe(initial[1]);
    expect(appended[1]?.userMessageGrouping.groupedWithNext).toBe(true);
    expect(appended[2]?.userMessageGrouping.groupedWithPrevious).toBe(true);
    const removed = group([first, second, reply], {});
    expect(removed[1]?.userMessageGrouping.groupedWithNext).toBe(false);
    const steer = {
      ...second,
      message: { ...second.message, inputIntent: "promoted_queued_to_steer" as const },
    };
    const singleSteer = group([first, steer], {});
    const steers = group(
      [{ ...first, message: { ...first.message, inputIntent: "steer" } }, steer],
      {},
    );
    expect(steers[1]?.userMessageGrouping.continuesSteer).toBe(true);
    expect(singleSteer[1]?.userMessageGrouping.continuesSteer).toBe(false);
    expect(steers[1]).not.toBe(singleSteer[1]);
  });

  it("marks the synthetic creation prompt pending without duplicating it", () => {
    const queued = {
      ...pending("creation"),
      creation: {
        projectId: ProjectId.make("project"),
        workspaceMode: "local" as const,
        branch: "main",
        worktreePath: null,
      },
    };
    const prompt = appendPendingThreadMessages([], [], [queued])[0]!;
    const synthetic = { ...prompt, pendingMessage: undefined };
    const result = appendPendingThreadMessages([synthetic], [synthetic], [queued]);
    expect(result).toHaveLength(1);
    expect(result[0]?.pendingMessage).toEqual(queued);
    expect(result[0]?.acknowledged).toBe(false);
  });

  it("keeps pending messages after newer agent activity in queue order", () => {
    const activity = {
      type: "thinking",
      runId: null,
      id: "thinking",
      createdAt: "2026-09-06T11:00:00.000Z",
    } as const;
    const entries = appendPendingThreadMessages(
      [activity],
      [],
      [pending("first"), pending("second")],
    );
    expect(entries.map((entry) => entry.id)).toEqual(["thinking", "first", "second"]);
    expect(entries[1]?.pendingMessage?.text).toBe("first");
  });

  it("shows one trailing timer only while an idle send is being delivered", () => {
    const append = createPendingTurnAppender();
    const environmentId = EnvironmentId.make("ahead");
    const sending = { ...pending("sending"), environmentId };
    recordServerClock(environmentId, {
      requestedAtMs: 0,
      receivedAtMs: 0,
      serverTimeMs: 120_000,
    });
    const held = { ...pending("held"), environmentId, dispatchMode: "queue" as const };
    const rows = appendPendingThreadMessages([], [], [sending, held]);
    const idle = { hideActivity: true, dispatchingMessageId: null };
    expect(append(rows, idle)).toBe(rows);
    expect(append(rows, { ...idle, dispatchingMessageId: held.messageId })).toBe(rows);
    const options = { ...idle, dispatchingMessageId: sending.messageId };
    expect(append(rows, options)).toMatchObject([
      { type: "message", createdAt: sending.createdAt },
      { type: "message" },
      { type: "working-timer", createdAt: "2026-09-06T10:02:00.000Z" },
    ]);
    const live = appendPendingThreadMessages(
      [{ id: "working-timer", type: "working-timer", runId: null, createdAt: sending.createdAt }],
      [],
      [sending, held],
    );
    expect(append(live, options)).toMatchObject([
      { type: "message" },
      { type: "message" },
      { type: "working-timer", createdAt: sending.createdAt },
    ]);
  });

  it("reuses the message id and suppresses the pending copy when delivery appears", () => {
    const queued = pending("sent");
    const optimistic = appendPendingThreadMessages([], [], [queued])[0]!;
    const delivered = { ...optimistic, pendingMessage: undefined };
    expect(appendPendingThreadMessages([delivered], [delivered], [queued])).toEqual([delivered]);
    expect(appendPendingThreadMessages([], [delivered], [queued])).toEqual([]);
  });

  it("stops showing an acknowledged message once the thread catches up, even when the feed hides it", () => {
    // A rolled-back or cancelled queued run keeps its message in projection.messages
    // while its user_message item leaves the visible feed.
    const echoed = pending("rolled-back");
    // A bounded projection pages an applied message out; it must not come back as pending.
    const pagedOut = { ...pending("paged-out"), sequence: 40 };
    const waiting = { ...pending("waiting"), sequence: 50 };
    const shown = selectPendingAcknowledgedMessages([echoed, pagedOut, waiting], {
      threadKey: "env:thread",
      queuedMessages: [],
      sequence: 45,
      projectedMessages: [{ id: echoed.messageId }],
    });
    expect(shown).toEqual([waiting]);
    expect(appendPendingThreadMessages([], [], shown).map((entry) => entry.id)).toEqual([
      "waiting",
    ]);
  });
});
