import { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type {
  ThreadFeedEntry,
  ThreadFeedLatestRun,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { createBotFeedDeriver } from "./botFeed.logic";

const runId = RunId.make("turn-1");
const threadId = ThreadId.make("bot");
const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;

const message = (
  id: string,
  role: "user" | "assistant",
  second: number,
  text = id,
  run = runId,
): ThreadFeedEntry => ({
  type: "message",
  id,
  createdAt: at(second),
  message: {
    id: MessageId.make(id),
    role,
    text,
    attachments: [],
    runId: run,
    streaming: false,
    visibility: "local",
    sourceThreadId: threadId,
    createdAt: at(second),
    updatedAt: at(second),
  },
});

const activity = (id: string, second: number, item: object, workEntry: object = {}) =>
  ({
    id,
    createdAt: at(second),
    workEntry: { id, createdAt: at(second), label: id, tone: "tool", ...workEntry },
    projectedItem: { item: { runId, ...item } },
  }) as never;

const group = (id: string, second: number, activities: ReadonlyArray<never>): ThreadFeedEntry => ({
  type: "activity-group",
  id,
  createdAt: at(second),
  runId,
  activities,
});

const running: ThreadFeedLatestRun = {
  runId,
  status: "running",
  startedAt: at(0),
  completedAt: null,
};

const settled = { threadId, latestRun: null, awaitingUser: false, greeting: null };

describe("createBotFeedDeriver", () => {
  it("shows a settled turn as your message and the Bot's final reply, never its setup prompt", () => {
    const failed = activity("failed", 6, {
      type: "error",
      status: "failed",
      failure: { class: "provider" },
    });
    const { rows, typing } = createBotFeedDeriver()(
      [
        message("setup", "user", 0),
        message("ask", "user", 0),
        group("tools", 1, [
          activity("wake", 1, { type: "notification" }),
          activity("thought", 2, { type: "reasoning" }),
        ]),
        message("progress", "assistant", 3),
        group("work", 4, [
          activity("launched", 5, { type: "thread_created" }),
          failed,
          activity("question", 6, { type: "user_input_request" }, { questionAnswer: {} }),
        ]),
        message("reply", "assistant", 7),
      ],
      settled,
    );
    expect(rows.map((row) => row.id)).toEqual(["ask", "work", "reply"]);
    expect(rows[1]).toMatchObject({ activities: [failed, { id: "question" }] });
    expect(typing).toBeNull();

    // A greeting Bot opens the chat by asking, before the user's first message.
    const greeted = createBotFeedDeriver()([message("ask", "user", 0)], {
      ...settled,
      greeting: { threadId, text: "What should I look after?", createdAt: at(0) },
    });
    expect(greeted.rows.map((row) => row.id)).toEqual(["bot-greeting", "ask"]);
  });

  it("keeps a turn the user did not start private, except what the Bot sends them", () => {
    const wakeRun = RunId.make("turn-2");
    const { rows } = createBotFeedDeriver()(
      [
        message("setup", "user", 0),
        message("ask", "user", 0),
        message("reply", "assistant", 1),
        group("wake", 2, [activity("wake", 2, { type: "notification", runId: wakeRun })]),
        message("wake-reply", "assistant", 3, "Worker done, nothing for you.", wakeRun),
        { type: "sent-message", id: "sent", createdAt: at(4), runId: wakeRun, text: "PR merged." },
      ],
      settled,
    );
    expect(rows.map((row) => row.id)).toEqual(["ask", "reply", "sent"]);
    expect(rows.at(-1)).toMatchObject({ message: { role: "assistant", text: "PR merged." } });

    // A worker's question and the Bot's answer to it, sent back to the worker, stay out of the chat.
    const agentRun = RunId.make("turn-3");
    const fromWorker = message(
      "from-worker",
      "user",
      5,
      "Push to main or feat/bots?",
      agentRun,
    ) as Extract<ThreadFeedEntry, { type: "message" }>;
    const agent = createBotFeedDeriver()(
      [
        message("setup", "user", 0),
        message("ask", "user", 0),
        message("reply", "assistant", 1),
        {
          ...fromWorker,
          message: {
            ...fromWorker.message,
            createdBy: "agent",
            senderThreadId: ThreadId.make("worker"),
          },
        },
        group("answer", 6, [
          activity("answer-worker", 6, {
            type: "dynamic_tool",
            runId: agentRun,
            toolName: "t3_thread_send",
          }),
        ]),
        message("agent-reply", "assistant", 7, "Told the worker: feat/bots.", agentRun),
      ],
      settled,
    );
    expect(agent.rows.map((row) => row.id)).toEqual(["ask", "reply"]);
  });

  it("hands a turn the user wrote into back to them, without a steer badge", () => {
    const wakeRun = RunId.make("turn-2");
    const steer = message("land it", "user", 4, "land it", wakeRun) as Extract<
      ThreadFeedEntry,
      { type: "message" }
    >;
    const feed = [
      message("setup", "user", 0),
      message("ask", "user", 0),
      message("reply", "assistant", 1),
      group("wake", 2, [activity("wake", 2, { type: "notification", runId: wakeRun })]),
      { ...steer, message: { ...steer.message, inputIntent: "steer" as const } },
    ];
    const typing = createBotFeedDeriver()(feed, {
      ...settled,
      latestRun: { ...running, runId: wakeRun },
    });
    expect(typing.rows.map((row) => row.id)).toEqual(["ask", "reply", "land it"]);
    expect(typing.rows.at(-1)).not.toMatchObject({ message: { inputIntent: "steer" } });
    expect(typing.typing).not.toBeNull();
    const answered = createBotFeedDeriver()(
      [...feed, message("landed", "assistant", 5, "Landed.", wakeRun)],
      settled,
    );
    expect(answered.rows.map((row) => row.id)).toEqual(["ask", "reply", "land it", "landed"]);
  });

  it("shows the sign-in card the Bot asked for, not a provider's own notice", () => {
    const signIn = activity("sign-in", 2, {
      type: "system_notice",
      mcpSignIn: { server: "gmail", requested: true },
    });
    const providerNotice = activity("provider", 2, {
      type: "system_notice",
      mcpSignIn: { server: "axiom" },
    });
    const { rows } = createBotFeedDeriver()(
      [
        message("setup", "user", 0),
        message("ask", "user", 0),
        group("notices", 2, [
          signIn,
          providerNotice,
          activity("other", 2, { type: "system_notice" }),
        ]),
      ],
      settled,
    );
    expect(rows.map((row) => row.id)).toEqual(["ask", "notices"]);
    expect(rows[1]).toMatchObject({ activities: [signIn] });
  });

  it("shows a moved Bot's earlier chat, whose messages belong to no run", () => {
    const { rows } = createBotFeedDeriver()(
      [
        message("job", "user", 0, "job", null as never),
        message("started", "assistant", 1, "started", null as never),
      ],
      { ...settled, greeting: { threadId, text: "What should I look after?", createdAt: at(0) } },
    );
    expect(rows.map((row) => row.id)).toEqual(["bot-greeting", "job", "started"]);
  });

  it("keeps a running turn's progress on the typing row, never in the chat", () => {
    const derive = createBotFeedDeriver();
    const toolsOnly = derive(
      [
        message("setup", "user", 0),
        message("ask", "user", 0),
        group("tools", 1, [activity("read", 1, { type: "dynamic_tool" })]),
      ],
      { ...settled, latestRun: running },
    );
    expect(toolsOnly.rows.map((row) => row.id)).toEqual(["ask"]);
    expect(toolsOnly.typing).toEqual({ type: "bot-typing", id: "bot-typing", createdAt: at(0) });

    const progressFeed = [
      message("setup", "user", 0),
      message("ask", "user", 0),
      message(
        "progress",
        "assistant",
        1,
        "Starting.\n\nI'll read [the report](t3-thread://x) for `0.2.0`.",
      ),
    ];
    const progress = derive(progressFeed, { ...settled, latestRun: running });
    expect(progress.rows.map((row) => row.id)).toEqual(["ask"]);
    expect(progress.typing).toMatchObject({ detail: "I'll read the report for 0.2.0." });
    // The same line keeps the same row, so the list does not redraw it.
    expect(derive(progressFeed, { ...settled, latestRun: running }).typing).toBe(progress.typing);

    // A Bot waiting on your approval or answer is not typing.
    expect(
      derive(progressFeed, { ...settled, latestRun: running, awaitingUser: true }).typing,
    ).toBeNull();
  });
});
