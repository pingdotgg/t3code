import { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { TimelineEntry } from "../../session-logic";
import { computeStableMessagesTimelineRows } from "../chat/MessagesTimeline.logic";
import { deriveBotTimelineRows } from "./botTimelineRows.logic";

const runId = RunId.make("turn-1");
const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;

const message = (
  id: string,
  role: "user" | "assistant",
  second: number,
  text = id,
  run = runId,
): TimelineEntry => ({
  id,
  kind: "message",
  createdAt: at(second),
  message: {
    id: MessageId.make(id),
    role,
    text,
    runId: run,
    createdAt: at(second),
    updatedAt: at(second),
    streaming: false,
  },
});

const work = (
  id: string,
  second: number,
  fields: Partial<Extract<TimelineEntry, { kind: "work" }>["entry"]>,
): TimelineEntry => ({
  id,
  kind: "work",
  createdAt: at(second),
  entry: { id, createdAt: at(second), runId, label: id, tone: "tool", ...fields },
});

const running = {
  latestRun: { runId, status: "running" as const, startedAt: at(0), completedAt: null },
  isWorking: true,
};

describe("deriveBotTimelineRows", () => {
  it("shows a settled turn as your message and the Bot's final reply, never its setup prompt", () => {
    const rows = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        work("wake", 1, { itemType: "notification", tone: "info" }),
        work("thought", 2, { itemType: "reasoning", tone: "thinking" }),
        message("progress", "assistant", 3),
        work("read-thread", 4, {}),
        {
          id: "launched",
          kind: "event",
          createdAt: at(5),
          projectedItem: { item: { type: "thread_created", runId } } as never,
        },
        work("failed", 6, { itemType: "error", toolLifecycleStatus: "failed", tone: "error" }),
        message("reply", "assistant", 7),
      ],
      isWorking: false,
    });
    expect(rows.map((row) => row.id)).toEqual(["ask", "failed", "reply"]);
    expect(rows.at(-1)).toMatchObject({ botAvatar: true, showAssistantMeta: true });

    // A greeting Bot opens the chat by asking, before the user's first message.
    const greeted = deriveBotTimelineRows(
      { timelineEntries: [message("ask", "user", 0)], isWorking: false },
      { text: "What should I look after?", createdAt: at(0) },
    );
    expect(greeted.map((row) => row.id)).toEqual(["bot-greeting", "ask"]);
  });

  it("shows a moved Bot's earlier chat, whose messages belong to no run", () => {
    const rows = deriveBotTimelineRows(
      {
        timelineEntries: [
          message("job", "user", 0, "job", null as never),
          message("started", "assistant", 1, "started", null as never),
          message("connect", "user", 2, "connect", null as never),
          message("connected", "assistant", 3, "connected", null as never),
        ],
        isWorking: false,
      },
      { text: "What should I look after?", createdAt: at(0) },
    );
    expect(rows.map((row) => row.id)).toEqual([
      "bot-greeting",
      "job",
      "started",
      "connect",
      "connected",
    ]);
  });

  it("keeps a turn the user did not start private, except what the Bot sends them", () => {
    const wakeRun = RunId.make("turn-2");
    const agentRun = RunId.make("turn-agent");
    const fromAgent = message("from-agent", "user", 4, "Push to main or feat/bots?", agentRun);
    const timelineEntries: TimelineEntry[] = [
      message("setup", "user", 0),
      message("ask", "user", 0),
      message("reply", "assistant", 1),
      work("wake", 2, { itemType: "notification", tone: "info", runId: wakeRun }),
      message("wake-reply", "assistant", 3, "Worker done, nothing for you.", wakeRun),
    ];
    expect(
      deriveBotTimelineRows({ timelineEntries, isWorking: false }).map((row) => row.id),
    ).toEqual(["ask", "reply"]);
    // A worker's question and the Bot's answer to it, sent back to the worker, stay out of the chat.
    expect(
      deriveBotTimelineRows({
        timelineEntries: [
          ...timelineEntries,
          fromAgent.kind === "message"
            ? {
                ...fromAgent,
                message: {
                  ...fromAgent.message,
                  createdBy: "agent" as const,
                  senderThreadId: ThreadId.make("worker"),
                },
              }
            : fromAgent,
          work("answer-worker", 5, { runId: agentRun, toolTitle: "t3_thread_send" }),
          message("agent-reply", "assistant", 6, "Told the worker: feat/bots.", agentRun),
        ],
        isWorking: false,
      }).map((row) => row.id),
    ).toEqual(["ask", "reply"]);
    const sent = deriveBotTimelineRows({
      timelineEntries: [
        ...timelineEntries,
        { id: "sent", kind: "sent-message", createdAt: at(4), runId: wakeRun, text: "PR merged." },
      ],
      isWorking: false,
    });
    expect(sent.map((row) => row.id)).toEqual(["ask", "reply", "sent"]);
    expect(sent.at(-1)).toMatchObject({ botAvatar: true, message: { text: "PR merged." } });

    // The user writing into that turn makes it theirs: it types, then its reply shows.
    const steer = {
      ...message("land it", "user", 4, "land it", wakeRun),
    } as Extract<TimelineEntry, { kind: "message" }>;
    const steered = [
      ...timelineEntries,
      { ...steer, message: { ...steer.message, inputIntent: "steer" as const } },
    ];
    const typing = deriveBotTimelineRows({
      timelineEntries: steered,
      latestRun: { runId: wakeRun, status: "running", startedAt: at(2), completedAt: null },
      isWorking: true,
    });
    expect(typing.map((row) => row.id)).toEqual(["ask", "reply", "land it", "bot-typing"]);
    expect(typing.find((row) => row.id === "land it")).not.toMatchObject({
      message: { inputIntent: "steer" },
    });
    const answered = deriveBotTimelineRows({
      timelineEntries: [...steered, message("landed", "assistant", 5, "Landed.", wakeRun)],
      isWorking: false,
    });
    expect(answered.map((row) => row.id)).toEqual(["ask", "reply", "land it", "landed"]);
  });

  it("shows the newest sign-in card the Bot asked for per server, not provider notices", () => {
    const signIn = (id: string, second: number, server: string, requested = true) =>
      work(id, second, {
        itemType: "system_notice",
        tone: "info",
        structuredPayload: {
          type: "system_notice",
          mcpSignIn: { server, ...(requested ? { requested: true } : {}) },
        } as never,
      });
    const rows = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        signIn("gmail-1", 1, "gmail"),
        signIn("axiom-1", 2, "axiom"),
        signIn("gmail-2", 3, "gmail"),
        signIn("codex-axiom", 4, "axiom", false),
        work("notice", 4, { itemType: "system_notice", tone: "info" }),
      ],
      isWorking: false,
    });
    expect(rows.map((row) => row.id)).toEqual(["ask", "axiom-1", "gmail-2"]);
  });

  it("marks where the Bot's context was compacted, in place of the /compact prompt", () => {
    const compactRun = RunId.make("turn-2");
    const rows = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 1),
        message("reply", "assistant", 2),
        message("compact", "user", 3, "/compact", compactRun),
        {
          ...work("compacted", 4, {
            runId: compactRun,
            sourceActivityKind: "context-compaction",
            structuredPayload: { type: "compaction", status: "completed" } as never,
          }),
        },
      ],
      isWorking: false,
    });
    expect(rows.map((row) => [row.id, row.kind])).toEqual([
      ["ask", "message"],
      ["reply", "message"],
      ["compacted", "context-compaction"],
    ]);
  });

  it("keeps a running turn's progress on the typing row, never in the chat", () => {
    const toolsOnly = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        work("read-thread", 1, {}),
      ],
      ...running,
    });
    expect(toolsOnly.map((row) => row.kind)).toEqual(["message", "bot-typing"]);
    expect(toolsOnly.at(-1)).not.toHaveProperty("detail");

    const progress = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        message(
          "progress",
          "assistant",
          1,
          "Starting.\n\nI'll read [the report](t3-thread://x) for `0.2.0`.",
        ),
      ],
      ...running,
    });
    expect(progress.map((row) => row.id)).toEqual(["ask", "bot-typing"]);
    expect(progress.at(-1)).toMatchObject({ detail: "I'll read the report for 0.2.0." });
    // A new progress line replaces the memoized typing row.
    const stable = computeStableMessagesTimelineRows(toolsOnly, { result: [], byId: new Map() });
    expect(computeStableMessagesTimelineRows(progress, stable).result).toEqual(progress);

    // The Bot's own pending approval stands in for the typing row.
    const approval = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        work("approve", 1, {
          projectedItem: { item: { type: "approval_request", requestId: "req-1" } } as never,
        }),
      ],
      pendingApprovalRequestIds: new Set(["req-1" as never]),
      ...running,
    });
    expect(approval.map((row) => row.id)).toEqual(["ask", "approve"]);
  });
});
