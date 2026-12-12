import {
  MessageId,
  ProviderThreadId,
  ScheduledTaskId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { scheduledSessionRunPredicate, scheduledSideSessionPredicate } from "./contextBoundary.ts";

type Projection = Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "turnItems">;

const codexThread = ProviderThreadId.make("codex-thread");
const scheduledThread = ProviderThreadId.make("claude-scheduled-thread");
const run = (ordinal: number, providerThreadId: ProviderThreadId, freshContext?: true) =>
  ({
    id: `run-${ordinal}`,
    ordinal,
    status: "completed",
    startedAt: null,
    providerThreadId,
    userMessageId: MessageId.make(`message-${ordinal}`),
    ...(freshContext === undefined ? {} : { freshContext }),
  }) as unknown as Projection["runs"][number];
const message = (ordinal: number, createdBy: "user" | "agent", scheduled?: true) =>
  ({
    id: MessageId.make(`message-${ordinal}`),
    createdBy,
    ...(scheduled === undefined ? {} : { scheduledTaskId: ScheduledTaskId.make("schedule") }),
  }) as Projection["messages"][number];
const scheduledPrompt = {
  type: "user_message",
  runId: "run-2",
  messageId: MessageId.make("message-2"),
  ordinal: 1,
  scheduledTaskId: ScheduledTaskId.make("schedule"),
} as unknown as Projection["turnItems"][number];
const providerThread = (firstRunOrdinal: number, lastRunOrdinal: number) =>
  ({ id: scheduledThread, firstRunOrdinal, lastRunOrdinal }) as Parameters<
    ReturnType<typeof scheduledSideSessionPredicate>
  >[0];

// Run 1 on Codex, a fresh scheduled run 2 on Claude, then run 3 continuing that Claude session.
const projection = (third: Projection["messages"]): Projection => ({
  runs: [run(1, codexThread), run(2, scheduledThread, true), run(3, scheduledThread)],
  messages: [message(1, "user"), message(2, "user"), ...third],
  turnItems: [scheduledPrompt],
});

describe("scheduled sessions", () => {
  it("makes a scheduled session the conversation once a user turn continued it", () => {
    const mixed = projection([message(3, "user")]);
    expect(scheduledSideSessionPredicate(mixed)(providerThread(2, 3))).toBe(false);
    const inScheduledSession = scheduledSessionRunPredicate(mixed);
    expect(mixed.runs.map(inScheduledSession)).toEqual([false, true, false]);
  });

  it("keeps a scheduled session apart when only a wake, a schedule or an unread run continued it", () => {
    const woken = projection([message(3, "agent")]);
    expect(scheduledSideSessionPredicate(woken)(providerThread(2, 3))).toBe(true);
    expect(woken.runs.map(scheduledSessionRunPredicate(woken))).toEqual([false, true, true]);
    expect(scheduledSideSessionPredicate(projection([]))(providerThread(2, 3))).toBe(true);
    const scheduledAgain = projection([message(3, "user", true)]);
    expect(scheduledSideSessionPredicate(scheduledAgain)(providerThread(2, 3))).toBe(true);
  });
});
