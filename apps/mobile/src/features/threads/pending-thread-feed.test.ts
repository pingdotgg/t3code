import { describe, expect, it } from "vite-plus/test";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import {
  appendAcceptedThreadMessages,
  appendPendingThreadMessages,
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
  it.each(["queue", "next-tool"] as const)(
    "keeps %s sends out of the chat while awaiting the server queue",
    (dispatchMode) => {
      const queued = { ...pending("follow-up"), dispatchMode };
      expect(appendPendingThreadMessages([], [], [queued])).toEqual([]);
    },
  );

  it.each([undefined, "auto", "steer", "restart"] as const)(
    "previews immediate %s sends while awaiting delivery",
    (dispatchMode) => {
      const message = {
        ...pending("immediate"),
        ...(dispatchMode === undefined ? {} : { dispatchMode }),
      };
      expect(appendPendingThreadMessages([], [], [message]).map((entry) => entry.id)).toEqual([
        message.messageId,
      ]);
    },
  );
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

  it("moves the assistant footer when a later answer arrives in the same run", () => {
    const group = createThreadFeedGrouping();
    const [prompt] = appendPendingThreadMessages([], [], [pending("prompt")]);
    if (prompt?.type !== "message") throw new Error("Expected a prompt");
    const runId = RunId.make("run");
    const answer = (id: string) => ({
      type: "message" as const,
      id,
      createdAt: prompt.createdAt,
      message: { ...prompt.message, role: "assistant" as const, id: MessageId.make(id), runId },
    });
    const first = answer("first");
    const last = answer("last");
    const initial = group([prompt, first], {});
    const feed = [prompt, first, last];
    const appended = group(feed, {});
    expect(appended[0]).toBe(initial[0]);
    expect(appended[1]).not.toBe(initial[1]);
    expect(initial[1]?.terminalAssistant).toBe(true);
    expect(appended[1]?.terminalAssistant).toBe(false);
    expect(appended[2]?.terminalAssistant).toBe(true);

    const folded = group([prompt, first], { unfoldedFeed: feed });
    expect(folded[1]).toBe(appended[1]);
    const failed = group(feed, { failedRunIds: new Set([runId]) });
    expect(failed[1]).toBe(appended[1]);
    expect(failed[2]).not.toBe(appended[2]);
    expect(failed[2]?.failedRun).toBe(true);
  });

  it("keeps the assistant footer on the answer when an async message follows it", () => {
    const group = createThreadFeedGrouping();
    const [prompt] = appendPendingThreadMessages([], [], [pending("prompt")]);
    if (prompt?.type !== "message") throw new Error("Expected a prompt");
    const now = DateTime.makeUnsafe(prompt.createdAt);
    const reply = (id: string, delivery?: "async") => ({
      ...prompt,
      id,
      message: {
        ...prompt.message,
        role: "assistant" as const,
        id: MessageId.make(id),
        runId: RunId.make("run"),
        projectedItem: {
          position: 0,
          visibility: "local" as const,
          sourceThreadId: ThreadId.make("thread"),
          sourceItemId: TurnItemId.make(id),
          item: {
            id: TurnItemId.make(id),
            type: "assistant_message" as const,
            threadId: ThreadId.make("thread"),
            runId: RunId.make("run"),
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            messageId: MessageId.make(id),
            status: "completed" as const,
            title: null,
            text: id,
            streaming: false,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            ...(delivery ? { delivery } : {}),
          },
        },
      },
    });
    const rows = group([prompt, reply("answer"), reply("note", "async")], {});
    expect(rows.map((row) => row.terminalAssistant)).toEqual([false, true, false]);
  });

  it("gives the last reply to each prompt the footer when imported replies have no run", () => {
    const group = createThreadFeedGrouping();
    const [first, second] = appendPendingThreadMessages(
      [],
      [],
      [pending("first"), pending("second")],
    );
    if (first?.type !== "message" || second?.type !== "message") {
      throw new Error("Expected prompts");
    }
    const reply = (id: string) => ({
      type: "message" as const,
      id,
      createdAt: first.createdAt,
      message: {
        ...first.message,
        role: "assistant" as const,
        id: MessageId.make(id),
        runId: null,
      },
    });
    const rows = group(
      [first, reply("progress"), reply("first-answer"), second, reply("second-answer")],
      {},
    );
    expect(rows.filter((row) => row.terminalAssistant).map((row) => row.id)).toEqual([
      "first-answer",
      "second-answer",
    ]);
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

    // An audio-only prompt has no text to anchor before the server lists its recording.
    const accepted = appendAcceptedThreadMessages([], [queued], queued);
    expect(accepted.map((entry) => entry.id)).toEqual([queued.messageId]);
    expect(accepted[0]?.pendingMessage).toBe(queued);
    expect(accepted[0]?.acknowledged).toBe(true);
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
