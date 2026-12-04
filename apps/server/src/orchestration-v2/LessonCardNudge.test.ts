import { describe, expect, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { lessonCardNudgeCommand, shouldNudgeLessonCard } from "./LessonCardNudge.ts";

const thread = {
  lesson: { topic: "Hash maps", depth: "working", purpose: "outcome" },
  sideChat: undefined,
  lineage: { relationshipToParent: null },
  archivedAt: null,
  deletedAt: null,
} as const;
const learnerMessage = {
  id: MessageId.make("learner-message"),
  runId: null,
  role: "user",
  text: "Teach me this",
  createdBy: "user",
  creationSource: "web",
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 0, 0, 0)),
} as const;
const run = {
  id: RunId.make("completed-run"),
  status: "completed",
  userMessageId: learnerMessage.id,
} as const;

type Input = Parameters<typeof shouldNudgeLessonCard>[0];
const input = (overrides: Partial<Input> = {}): Input => ({
  thread,
  completedRun: run,
  runs: [run],
  messages: [learnerMessage],
  turnItems: [],
  ...overrides,
});

describe("shouldNudgeLessonCard", () => {
  it("nudges only a learner-started lesson run that left no card open", () => {
    expect(shouldNudgeLessonCard(input())).toBe(true);
    const cardReply = {
      ...learnerMessage,
      id: MessageId.make("card:reply"),
      role: "assistant",
    } as const;
    expect(shouldNudgeLessonCard(input({ messages: [learnerMessage, cardReply] }))).toBe(false);
    const serverMessage = {
      ...learnerMessage,
      createdBy: "agent",
      creationSource: "server",
    } as const;
    expect(shouldNudgeLessonCard(input({ messages: [serverMessage] }))).toBe(false);
    expect(shouldNudgeLessonCard(input({ thread: { ...thread, sideChat: {} } }))).toBe(false);
    expect(
      shouldNudgeLessonCard(
        input({ thread: { ...thread, lineage: { relationshipToParent: "subagent" } } }),
      ),
    ).toBe(false);
    expect(shouldNudgeLessonCard(input({ thread: { ...thread, lesson: undefined } }))).toBe(false);
    expect(shouldNudgeLessonCard(input({ runs: [run, { status: "queued" }] }))).toBe(false);
  });

  // Walk r15: every nudge followed a reply that already asked something or closed the lesson.
  it.each([
    ["ends with a teaching statement", "Friction always opposes the sliding.", true],
    [
      "asks a rhetorical question mid-way",
      "So what happens at the top? The velocity is zero there, so the block stops.",
      true,
    ],
    [
      "lists long options",
      `When you're ready, tell me which of these you want next:\n${"- **Practise:** mixed ramp problems with friction and angles, one at a time.\n".repeat(5)}`,
      false,
    ],
    ["asks a plain question", "Which force points into the ramp?", false],
    [
      "offers a choice",
      "Next step: practise, or move on to rewards.\n\nTell me which you'd like.",
      false,
    ],
    [
      "lists options",
      "When you're ready, tell me which of these you want next:\n- **Practise:** mixed ramp problems.\n- **Learn:** blocks at rest.",
      false,
    ],
    ["asks for a reply", "Reply with your answer, or tell me to retry the card.", false],
    ["offers a retry", "If you want me to try the helper anyway, say so.", false],
    ["wraps up", "I can cover it next time, or run a mixed practice set.", false],
  ])("after a reply that %s: %s", (_case, reply, nudges) => {
    const assistant = {
      ...learnerMessage,
      id: MessageId.make("tutor-reply"),
      role: "assistant",
      runId: run.id,
      text: reply,
    } as const;
    expect(shouldNudgeLessonCard(input({ messages: [learnerMessage, assistant] }))).toBe(nudges);
  });

  it("does not nudge after a run that saved to What you know", () => {
    const save = {
      id: TurnItemId.make("save"),
      threadId: ThreadId.make("lesson"),
      runId: run.id,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-12-03T00:00:00Z"),
      type: "dynamic_tool",
      toolName: "mcp__t3_code__knowledge_map_mark_done",
      input: {},
      output: { saved: true },
    } as const;
    expect(shouldNudgeLessonCard(input({ turnItems: [save] }))).toBe(false);
    expect(shouldNudgeLessonCard(input({ turnItems: [{ ...save, status: "failed" }] }))).toBe(true);
    expect(
      shouldNudgeLessonCard(input({ turnItems: [{ ...save, output: { isError: true } }] })),
    ).toBe(true);
    expect(
      shouldNudgeLessonCard(input({ turnItems: [{ ...save, runId: RunId.make("earlier-run") }] })),
    ).toBe(true);
    expect(
      shouldNudgeLessonCard(input({ turnItems: [{ ...save, toolName: "knowledge_map_read" }] })),
    ).toBe(true);
  });

  it("reads a reply sent with send_to_user", () => {
    const sent = (text: string, second: number) =>
      ({
        id: TurnItemId.make(`sent-${second}`),
        threadId: ThreadId.make("lesson"),
        runId: run.id,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: second,
        status: "completed",
        title: null,
        startedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 0, 0, second)),
        completedAt: null,
        updatedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 0, 0, second)),
        type: "dynamic_tool",
        toolName: "mcp__t3-code__send_to_user",
        input: { message: text },
        output: { structuredContent: { sentMessage: text } },
      }) as const;
    const statement = {
      ...learnerMessage,
      id: MessageId.make("tutor-statement"),
      role: "assistant",
      runId: run.id,
      text: "Friction always opposes the sliding.",
      createdAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 0, 0, 20)),
    } as const;
    const ask = sent("Want another ramp, or stop here?", 30);
    expect(
      shouldNudgeLessonCard(input({ messages: [learnerMessage, statement], turnItems: [ask] })),
    ).toBe(false);
    expect(
      shouldNudgeLessonCard(
        input({ messages: [learnerMessage, statement], turnItems: [sent(ask.input.message, 10)] }),
      ),
    ).toBe(true);
  });

  it("does not nudge after an offer to stop here", () => {
    for (const text of [
      "Saved to What you know: vectors. Next step: I can take you to forces. Or you can stop here.",
      "We can practise more, or stop here.",
      "You can stop for today.",
    ]) {
      const assistant = {
        ...learnerMessage,
        id: MessageId.make("tutor-wrap-up"),
        role: "assistant",
        runId: run.id,
        text,
      } as const;
      expect(shouldNudgeLessonCard(input({ messages: [learnerMessage, assistant] }))).toBe(false);
    }
  });

  it("does not nudge after the learner asks to stop", () => {
    for (const text of [
      "thats enough for today, thanks. i will stop here",
      "Let's stop here",
      "ok stop",
    ]) {
      expect(shouldNudgeLessonCard(input({ messages: [{ ...learnerMessage, text }] }))).toBe(false);
    }
    for (const text of [
      "My thinking: the block slides up, stops for an instant, then slides back down",
      "That's enough friction to stop the block",
    ]) {
      expect(shouldNudgeLessonCard(input({ messages: [{ ...learnerMessage, text }] }))).toBe(true);
    }
  });

  it("sends the nudge as a quiet system notification, not a learner bubble", () => {
    const command = lessonCardNudgeCommand(ThreadId.make("lesson"), run.id);
    expect(command.notification.source).toEqual({ kind: "system" });
  });
});
