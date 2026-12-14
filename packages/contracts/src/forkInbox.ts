import { ProviderInstanceId } from "./providerInstance.ts";
import * as Schema from "effect/Schema";
import {
  CommandId,
  PositiveInt,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

const label = TrimmedNonEmptyString.check(Schema.isMaxLength(240));
export const ForkInboxQuestion = Schema.Struct({
  signInInstanceId: Schema.optional(ProviderInstanceId),
  header: label,
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  context: TrimmedNonEmptyString.check(Schema.isMaxLength(8000)),
  options: Schema.Array(
    Schema.Struct({
      label,
      description: TrimmedNonEmptyString.check(Schema.isMaxLength(1000)),
    }),
  ).check(Schema.isMaxLength(12)),
  multiSelect: Schema.optional(Schema.Boolean),
});

export const ForkInboxUpdate = Schema.Struct({
  requestId: RuntimeRequestId,
  revision: PositiveInt,
  replacement: Schema.optional(ForkInboxQuestion),
  withdrawReason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1000))),
});

export const ForkInboxCommand = Schema.Struct({
  type: Schema.Literal("fork.inbox.record"),
  commandId: CommandId,
  threadId: ThreadId,
  session: TrimmedNonEmptyString,
  change: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("ask"),
      questions: Schema.Array(ForkInboxQuestion).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(8),
      ),
    }),
    Schema.Struct({ type: Schema.Literal("update"), ...ForkInboxUpdate.fields }),
  ]),
});
export type ForkInboxCommand = typeof ForkInboxCommand.Type;

export const forkInboxRequestId = (commandId: CommandId, index: number) =>
  RuntimeRequestId.make(`fork:inbox:${commandId}:${index}`);

export function forkInboxHistory(item: import("./orchestrationV2.ts").OrchestrationV2TurnItem) {
  if (item.type !== "user_input_request") return undefined;
  const q = item.questions[0];
  if (!q?.forkRevision) return undefined;
  const answer = item.questionAnswer?.answers[q.id];
  const text = typeof answer === "string" ? answer : Array.isArray(answer) ? answer.join(", ") : "";
  return {
    revisions: (item.forkPriorQuestions ?? []).map((previous) => ({
      id: previous.id,
      version: previous.forkRevision,
      lines: [
        previous.question,
        previous.forkContext ?? "",
        ...previous.options.map((o) => o.label + " · " + o.description),
      ],
    })),
    question: q.question,
    context: q.forkContext ?? "",
    options: q.options.map((option) => option.label + " · " + option.description),
    answer: text,
    reason: item.status === "cancelled" ? item.title : null,
  };
}

// Keep a delivery visible when its original question is outside the loaded page.
export function forkInboxAnswerVisibleOnCard(
  runs: ReadonlyMap<string, string | null>,
  id: string,
  runId: string | null,
) {
  const origin = runs.get(id);
  return origin === runId || (origin !== undefined && id.startsWith("async-answer:fork:inbox:"));
}

export function forkInboxDetail(item: import("./orchestrationV2.ts").OrchestrationV2TurnItem) {
  const record = forkInboxHistory(item);
  if (!record) return undefined;
  return [
    record.question,
    record.context,
    record.options.join("\n"),
    record.reason,
    ...record.revisions.map(({ version, lines }) => ["v" + version, ...lines].join("\n")),
  ]
    .filter(Boolean)
    .join("\n\n");
}
