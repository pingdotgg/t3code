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
const message = (
  ordinal: number,
  createdBy: "user" | "agent" | "system",
  origin?: { readonly scheduled?: true; readonly completionOf?: number },
) =>
  ({
    id: MessageId.make(`message-${ordinal}`),
    createdBy,
    ...(origin?.scheduled === undefined
      ? {}
      : { scheduledTaskId: ScheduledTaskId.make("schedule") }),
    ...(origin?.completionOf === undefined
      ? {}
      : { delegatedCompletion: { parentRunId: `run-${origin.completionOf}` } }),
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
  messages: [message(1, "user"), message(2, "user", { scheduled: true }), ...third],
  turnItems: [scheduledPrompt],
});

describe("scheduled sessions", () => {
  it("makes a scheduled session the conversation once a user turn continued it", () => {
    const mixed = projection([message(3, "user")]);
    expect(scheduledSideSessionPredicate(mixed)(providerThread(2, 3))).toBe(false);
    const inScheduledSession = scheduledSessionRunPredicate(mixed);
    expect(mixed.runs.map(inScheduledSession)).toEqual([false, true, false]);
    // A completion of the user's own delegated tasks is part of the conversation too.
    const withCompletion: Projection = {
      ...mixed,
      runs: [...mixed.runs, run(4, scheduledThread)],
      messages: [...mixed.messages, message(4, "system", { completionOf: 3 })],
    };
    expect(withCompletion.runs.map(scheduledSessionRunPredicate(withCompletion))).toEqual([
      false,
      true,
      false,
      false,
    ]);
  });

  it("keeps a scheduled session apart when only a wake, a schedule or an unread run continued it", () => {
    const woken = projection([message(3, "agent")]);
    expect(scheduledSideSessionPredicate(woken)(providerThread(2, 3))).toBe(true);
    expect(woken.runs.map(scheduledSessionRunPredicate(woken))).toEqual([false, true, true]);
    expect(scheduledSideSessionPredicate(projection([]))(providerThread(2, 3))).toBe(true);
    const scheduledAgain = projection([message(3, "user", { scheduled: true })]);
    expect(scheduledSideSessionPredicate(scheduledAgain)(providerThread(2, 3))).toBe(true);
    const completion = projection([message(3, "system", { completionOf: 2 })]);
    expect(scheduledSideSessionPredicate(completion)(providerThread(2, 3))).toBe(true);
    expect(completion.runs.map(scheduledSessionRunPredicate(completion))).toEqual([
      false,
      true,
      true,
    ]);
  });
});
