import {
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import type { TurnFoldReplyEntry } from "../turnFoldReplies.ts";
import { questionAnswerEntries } from "@t3tools/shared/questionAnswers";
import { mSource, msg, type M } from "gt-i18n";

type AnswerRow = OrchestrationV2ProjectedTurnItem & {
  readonly originalQuestion?: OrchestrationV2ProjectedTurnItem;
};

const answerRows = new WeakMap<OrchestrationV2ProjectedTurnItem, AnswerRow>();

export function projectQuestionAnswers(rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) {
  const questions = new Map<string, OrchestrationV2ProjectedTurnItem>();
  const replies = new Map<string, OrchestrationV2ProjectedTurnItem>();
  for (const row of rows) {
    const { item } = row;
    if (item.type === "user_input_request" && item.questionAnswer) {
      questions.set(`async-answer:${item.questionAnswer.requestId}`, row);
    } else if (
      item.type === "user_message" &&
      item.messageId.startsWith("async-answer:") &&
      !(item.inputIntent === "queued_turn" && item.status === "pending")
    ) {
      replies.set(item.messageId, row);
    }
  }

  // Keep the expandable question's identity, but show it once where the reply arrived.
  // A reply that starts another run still serves as that run's prompt.
  const pairs = new Map<OrchestrationV2ProjectedTurnItem, OrchestrationV2ProjectedTurnItem>();
  for (const [messageId, reply] of replies) {
    const question = questions.get(messageId);
    if (
      question?.sourceThreadId !== reply.sourceThreadId ||
      question.item.runId !== reply.item.runId
    )
      continue;
    pairs.set(question, reply);
    pairs.set(reply, question);
  }

  function project(row: OrchestrationV2ProjectedTurnItem): OrchestrationV2ProjectedTurnItem | null {
    const paired = pairs.get(row);
    if (!paired) return row;
    if (row.item.type === "user_input_request") return null;
    const cached = answerRows.get(row);
    if (cached?.originalQuestion === paired) return cached;
    const answer = {
      ...paired,
      originalQuestion: paired,
      position: row.position,
      item: {
        ...paired.item,
        ordinal: row.item.ordinal,
        startedAt: row.item.startedAt ?? row.item.updatedAt,
      },
    };
    answerRows.set(row, answer);
    return answer;
  }
  return { pairs, project, questions };
}

// Folding keeps the assistant reply that explained a question, even if the user answered later.
export function turnFoldReplies<Entry>(
  group: {
    entries: readonly Entry[];
    steerSegments: readonly { startIndex: number; steer: Entry }[];
  },
  toReply: (entry: Entry) => TurnFoldReplyEntry | TurnFoldReplyEntry[] | null,
  ordinal: (entry: Entry, part: number) => number | undefined,
  questionRow: (entry: Entry) => AnswerRow | undefined,
) {
  const replies: TurnFoldReplyEntry[] = [];
  const ordinals: (number | undefined)[] = [];
  let steerIndex = 0;
  for (let index = 0; index <= group.entries.length; index++) {
    const segment = group.steerSegments[steerIndex];
    if (segment?.startIndex === index) {
      replies.push({ kind: "steer" });
      ordinals.push(ordinal(segment.steer, 0));
      steerIndex++;
    }
    const entry = group.entries[index];
    if (entry === undefined) continue;
    const reply = toReply(entry);
    if (!reply) continue;
    const question = questionRow(entry)?.originalQuestion;
    if (question) {
      const at =
        ordinals.findLastIndex((value) => value !== undefined && value < question.item.ordinal) + 1;
      replies.splice(at, 0, { kind: "question-answer" });
      ordinals.splice(at, 0, question.item.ordinal);
    } else if (Array.isArray(reply)) {
      for (const [partIndex, part] of reply.entries()) {
        replies.push(part);
        ordinals.push(ordinal(entry, partIndex));
      }
    } else {
      replies.push(reply);
      ordinals.push(ordinal(entry, 0));
    }
  }
  return replies;
}

export function userInputRequestQuestions(item: OrchestrationV2TurnItem | undefined) {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

export function getQuestionAnswerHistory(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReturnType<typeof userInputRequestQuestions>,
  resolve: M = mSource,
) {
  const entries = questionAnswerEntries(answer, questions).map(({ noneSelected, ...entry }) => ({
    ...entry,
    text: noneSelected ? resolve(msg("None selected")) : entry.text,
  }));
  const preview =
    entries
      .map((entry) => entry.text)
      .filter(Boolean)
      .join(" · ") ||
    entries.flatMap((entry) => entry.attachments.map((file) => file.name)).join(", ");
  return { entries, preview: preview.replace(/\s+/g, " ").trim() };
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}
