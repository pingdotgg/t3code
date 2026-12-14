import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2OpeningTurn,
  OrchestrationV2ReviewOutcome,
  OrchestrationV2ReviewSubject,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2SubagentReview,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpReviewRecord } from "@t3tools/contracts/orchestratorMcp";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Digest is effectful; these review helpers stay plain functions.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { outputRequestProblem } from "./runOutput.ts";

const SUBMITTED_VERDICTS = ["approved", "changes_required", "blocked"] as const;

/** Asked of a pinned reviewer's run: the verdict is data it submits, never read from its report. */
export const REVIEW_VERDICT_SCHEMA = {
  type: "object",
  properties: { verdict: { type: "string", enum: [...SUBMITTED_VERDICTS] } },
  required: ["verdict"],
  additionalProperties: false,
};

const decodeSubmission = Schema.decodeUnknownOption(
  Schema.Struct({ verdict: Schema.Literals(SUBMITTED_VERDICTS) }),
  { onExcessProperty: "error" },
);

export function reviewVerdictSchema(subject: OrchestrationV2ReviewSubject) {
  if (subject.path === undefined) return REVIEW_VERDICT_SCHEMA;
  return {
    ...REVIEW_VERDICT_SCHEMA,
    properties: {
      ...REVIEW_VERDICT_SCHEMA.properties,
      head: { type: "string", enum: [subject.head] },
    },
    required: [...REVIEW_VERDICT_SCHEMA.required, "head"],
  };
}

/** The verdict a pinned review's task asks its reviewer to submit, when its text can ask for one. */
export function verdictRequest(subject: OrchestrationV2ReviewSubject, task: string) {
  const schema = reviewVerdictSchema(subject);
  return outputRequestProblem(schema, { text: task }) === null ? schema : undefined;
}

/**
 * A review placed in its round, with the note the server added to its task. Its subject, which a
 * verdict is recorded for, is kept only when the task asks for that verdict.
 */
export function withReviewEvidence(
  placed: OrchestrationV2SubagentReview | undefined,
  evidence: Pick<OrchestrationV2SubagentReview, "subject" | "serverNote"> | undefined,
  task: string,
) {
  const { subject } = evidence ?? {};
  const verdictSchema = subject === undefined ? undefined : verdictRequest(subject, task);
  const review =
    placed === undefined || evidence === undefined
      ? placed
      : {
          ...placed,
          serverNote: evidence.serverNote,
          ...(verdictSchema === undefined ? {} : { subject }),
        };
  return { review, verdictSchema };
}

const decodeTargetedSubmission = Schema.decodeUnknownOption(
  Schema.Struct({ verdict: Schema.Literals(SUBMITTED_VERDICTS), head: Schema.String }),
  { onExcessProperty: "error" },
);

/** Everything in a reviewer's thread that the reviewer did not write. */
export interface ReviewerThread {
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "text" | "attachments" | "context">
  >;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id">>;
  readonly attempts: ReadonlyArray<Pick<OrchestrationV2RunAttempt, "id">>;
  readonly runtimeRequests: ReadonlyArray<
    Pick<OrchestrationV2RuntimeRequest, "answers" | "feedback">
  >;
}

/** How a reviewer's instruction is compared across machines without sending it back. */
export const instructionDigest = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("hex");

/**
 * How the reviewer answered, when its first turn is the only thing that happened in its thread:
 * one run, one attempt, its unedited instruction and nothing anyone added to it. A verdict from
 * any later turn could be about another request or an unverified checkout, so which turns are
 * harmless is never judged. Judged where the reviewer ran, since only there is all of it known.
 */
export function openingTurnOf(input: {
  readonly thread: ReviewerThread;
  readonly isInstruction: (message: ReviewerThread["messages"][number]) => boolean;
  /** What the run the task ends on gave `t3_submit_output`. */
  readonly output: OrchestrationV2Run["output"];
  readonly reviewer: OrchestrationV2ReviewOutcome["reviewer"];
}): OrchestrationV2OpeningTurn | undefined {
  const { thread } = input;
  const [instruction, ...others] = thread.messages;
  if (
    new Set(thread.runs.map((run) => run.id)).size !== 1 ||
    new Set(thread.attempts.map((attempt) => attempt.id)).size !== 1 ||
    others.length !== 0 ||
    instruction === undefined ||
    !input.isInstruction(instruction) ||
    instruction.attachments.length !== 0 ||
    instruction.context !== undefined ||
    thread.runtimeRequests.some(
      (request) => request.answers !== undefined || request.feedback !== undefined,
    )
  ) {
    return undefined;
  }
  // A result that reached the completed run may or may not be there when it is read.
  const submitted = input.output?.afterRunEnded === true ? undefined : input.output?.value;
  return submitted === undefined
    ? { reviewer: input.reviewer }
    : { submitted, reviewer: input.reviewer };
}

/**
 * A review task with its answer judged, in the write that ends it. A verdict is recorded only for a
 * pinned commit that was reviewed in one turn; a task that ends any other way drops an earlier one.
 */
export function withReviewOutcome(
  task: OrchestrationV2Subagent,
  answer?: OrchestrationV2OpeningTurn,
): OrchestrationV2Subagent {
  if (task.review === undefined) return task;
  const { outcome: _outcome, ...review } = task.review;
  const { subject } = review;
  if (task.status !== "completed" || subject === undefined || answer === undefined) {
    return { ...task, review };
  }
  const submission =
    subject.path === undefined
      ? decodeSubmission(answer.submitted)
      : decodeTargetedSubmission(answer.submitted).pipe(
          Option.filter((result) => result.head === subject.head),
        );
  const verdict = Option.isSome(submission) ? submission.value.verdict : "unstated";
  return { ...task, review: { ...review, outcome: { verdict, reviewer: answer.reviewer } } };
}

/** A task with a recorded outcome as `t3_review_records` reports it; none for any other task. */
export function reviewRecordOf(task: OrchestrationV2Subagent): OrchestratorMcpReviewRecord[] {
  const review = task.review;
  if (!review?.outcome || !review.subject || task.completedAt === null) return [];
  return [
    {
      taskId: task.id,
      threadId: task.threadId,
      reviewerThreadId: task.childThreadId ?? task.remoteChild?.threadId ?? null,
      ...(task.remoteChild === undefined
        ? {}
        : { reviewerEnvironmentId: task.remoteChild.environmentId }),
      head: review.subject.head,
      base: review.subject.base ?? null,
      tree: review.subject.tree ?? null,
      branch: review.subject.branch ?? null,
      verdict: review.outcome.verdict,
      reviewer: review.outcome.reviewer,
      part: review.part,
      round: review.round,
      completedAt: DateTime.formatIso(task.completedAt),
    },
  ];
}
