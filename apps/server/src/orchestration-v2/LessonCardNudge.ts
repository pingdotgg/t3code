import {
  CommandId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { openLessonCardItemId } from "@t3tools/shared/quizCard";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { compactDynamicToolOutput, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ACTIVE_RUN_STATUSES } from "./ThreadManagementService.ts";

const LESSON_CARD_NUDGE_TEXT =
  "The learner has nothing to answer: your last reply ended without a card. Ask one card now (quiz_card or question_card) on a new case that needs a step your teaching didn't do. Give the case's facts in the card's reply, not the formula or steps that answer it. If the learner asked to stop or not to be quizzed, reply with one short line instead.";

// Walk r15: tutors close with "Tell me which you'd like" or "next time", rarely a "?".
const INVITES_REPLY =
  /\?[*_)"\u201d\s]*$|\b(?:tell me|let me know|say so|reply with|your call|would you like|do you want|want me to|next time|see you|(?:you can|or) stop here|stop for today)\b/iu;
const ASKS_TO_STOP =
  /^\W*(?:ok(?:ay)?\W+)?stop\b|\b(?:stop here|stop for (?:today|now)|let'?s stop|i(?:'ll| will) stop|enough for (?:today|now)|done for (?:today|now)|call it a day|no more (?:cards|questions|quiz\w*|for (?:today|now))|(?:don'?t|do not) quiz me)\b/iu;
const TRAILING_LIST = /(?:\n[ \t]*(?:[-*+]|\d+[.)])[ \t][^\n]*)+$/u;
const THINKING_ID = /(?::|%3A)thinking(?::|%3A)/iu;

type NudgeMessage = Pick<
  OrchestrationV2ConversationMessage,
  "id" | "runId" | "role" | "text" | "createdBy" | "creationSource" | "createdAt"
>;

/**
 * A lesson run the learner started ended with no card open and nothing else to answer. Runs
 * started by a server message, the nudge's own included, never qualify, so a lesson is nudged at
 * most once per learner turn. A learner turn continued after a server restart is one of those.
 */
export function shouldNudgeLessonCard(input: {
  readonly thread: {
    readonly lesson?: unknown;
    readonly sideChat?: unknown;
    readonly lineage: { readonly relationshipToParent: string | null };
    readonly archivedAt: unknown;
    readonly deletedAt: unknown;
  };
  readonly completedRun: Pick<OrchestrationV2Run, "id" | "userMessageId">;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "status">>;
  readonly messages: ReadonlyArray<NudgeMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): boolean {
  const { thread, completedRun, runs, messages, turnItems } = input;
  const started = messages.find((message) => message.id === completedRun.userMessageId);
  // Opus often ends a turn with send_to_user, which clients show as the tutor's own text.
  const reply = [
    ...messages.flatMap((message) =>
      message.role === "assistant" &&
      message.runId === completedRun.id &&
      message.text.trim() !== "" &&
      !THINKING_ID.test(message.id)
        ? [{ text: message.text, at: DateTime.toEpochMillis(message.createdAt) }]
        : [],
    ),
    ...turnItems.flatMap((item) => {
      const text =
        item.runId === completedRun.id && item.type === "dynamic_tool"
          ? sentMessageFromToolItem(item)
          : undefined;
      return text === undefined
        ? []
        : [{ text, at: DateTime.toEpochMillis(item.startedAt ?? item.updatedAt) }];
    }),
  ]
    .toSorted((a, b) => a.at - b.at)
    .at(-1);
  // An options list after "tell me which:" would push the ask out of the tail.
  const tail = reply?.text.trim().replace(TRAILING_LIST, "").slice(-300) ?? "";
  return (
    thread.lesson !== undefined &&
    thread.sideChat === undefined &&
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    started !== undefined &&
    !(started.createdBy === "agent" && started.creationSource === "server") &&
    !ASKS_TO_STOP.test(started.text) &&
    !INVITES_REPLY.test(tail) &&
    !turnItems.some(
      (item) =>
        item.runId === completedRun.id &&
        item.type === "dynamic_tool" &&
        resolveT3McpToolId(item.toolName) === "knowledge_map_mark_done" &&
        item.status === "completed" &&
        !compactDynamicToolOutput(item.output)?.isError,
    ) &&
    !runs.some(
      (run) =>
        run.status === "queued" || ACTIVE_RUN_STATUSES.some((status) => status === run.status),
    ) &&
    openLessonCardItemId(messages) === undefined
  );
}

/** A notification shows as a quiet row; the model still reads the text. */
export function lessonCardNudgeCommand(
  threadId: OrchestrationV2Run["threadId"],
  runId: OrchestrationV2Run["id"],
) {
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`server:lesson-card-nudge:${threadId}:${runId}`),
    messageId: MessageId.make(`message:lesson-card-nudge:${threadId}:${runId}`),
    threadId,
    text: LESSON_CARD_NUDGE_TEXT,
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "Asked for a practice card",
    },
    attachments: [],
    createdBy: "agent",
    creationSource: "server",
    dispatchMode: { type: "queue_after_active" },
  } as const;
}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const nudge = Effect.fn("LessonCardNudge.nudge")(
    function* (threadId: OrchestrationV2Run["threadId"], completedRun: OrchestrationV2Run) {
      const thread = yield* projections.findThread(threadId);
      if (thread?.lesson === undefined) return;
      // A learner who writes back at once needs no nudge, and would otherwise queue behind it.
      yield* Effect.sleep("5 seconds");
      const records = yield* projections.getThreadRecords(
        threadId,
        ["runs", "messages", "turnItems"],
        {
          turnItemRunIds: [completedRun.id],
          turnItemTypes: ["dynamic_tool"],
        },
      );
      if (!shouldNudgeLessonCard({ ...records, completedRun })) return;
      yield* orchestrator.dispatch(lessonCardNudgeCommand(threadId, completedRun.id));
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("lesson card nudge skipped", { threadId, cause }),
        ),
      ),
  );

  const start = Effect.fn("LessonCardNudge.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting nudge.
    const waiting = yield* FiberMap.make<OrchestrationV2Run["threadId"]>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(waiting, event.threadId, nudge(event.threadId, event.payload))
          : Effect.void,
      ),
    );
  });

  return { start };
});
