import {
  codexFeedbackMessage,
  type CodexFeedbackSubmission,
} from "@t3tools/client-runtime/state/threads";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as UiAtom from "effect/ui/UiAtom";
import type { M } from "gt-i18n";

import { ThreadRow } from "../../domain/thread/timeline.ts";

const details = { id: MessageId, command: Schema.String, createdAt: Schema.String };

const Submission = Schema.Union([
  Schema.Struct({ ...details, status: Schema.Literals(["uploading", "interrupted"]) }),
  Schema.Struct({ ...details, status: Schema.Literal("sent"), feedbackId: Schema.String }),
  Schema.Struct({ ...details, status: Schema.Literal("failed"), errorMessage: Schema.String }),
]);

const submissionsAtom = Atom.family((_key: string) =>
  Atom.make<ReadonlyArray<CodexFeedbackSubmission>>([]).pipe(Atom.keepAlive),
);

/**
 * apps/web's feedbackSubmissionsByThreadKey: a thread's Codex `/feedback` uploads this session, by
 * the composer's thread key. The composer shows each as a banner; the timeline shows the exchange.
 * The upload Command writes it, so a result that lands after the composer unmounts still shows.
 */
export const CodexFeedbackSubmissions = UiAtom.family(submissionsAtom, {
  name: "CodexFeedbackSubmissions",
  schema: Schema.Array(Submission),
});

/** Adds the submission, or replaces the one with its id. */
export const upsertSubmission = (
  list: ReadonlyArray<CodexFeedbackSubmission>,
  submission: CodexFeedbackSubmission,
) =>
  list.some((entry) => entry.id === submission.id)
    ? list.map((entry) => (entry.id === submission.id ? submission : entry))
    : [...list, submission];

/** apps/web's anchored timeline messages: the command, then OpenAI's answer, per submission. */
export const codexFeedbackTimelineMessages = (
  submissions: ReadonlyArray<CodexFeedbackSubmission>,
  m: M,
) =>
  submissions.flatMap((submission) =>
    submission.status === "interrupted"
      ? []
      : [
          codexFeedbackMessage(submission, "user", m),
          codexFeedbackMessage(submission, "assistant", m),
        ],
  );

const feedbackRows = new WeakMap<
  ReadonlyArray<ThreadRow>,
  {
    readonly submissions: ReadonlyArray<CodexFeedbackSubmission>;
    readonly rows: ReadonlyArray<ThreadRow>;
  }
>();

/**
 * The thread's rows with each `/feedback` exchange placed by when it was sent, as apps/web's
 * anchored messages. Kept by identity while neither the rows nor the submissions change.
 */
export function withFeedbackRows(
  rows: ReadonlyArray<ThreadRow>,
  submissions: ReadonlyArray<CodexFeedbackSubmission>,
  m: M,
): ReadonlyArray<ThreadRow> {
  if (submissions.length === 0) return rows;
  const hit = feedbackRows.get(rows);
  if (hit !== undefined && hit.submissions === submissions) return hit.rows;
  const next = [...rows];
  for (const message of codexFeedbackTimelineMessages(submissions, m)) {
    const row =
      message.role === "user"
        ? ThreadRow.UserMessage({
            id: message.id,
            messageId: message.id,
            runId: null,
            text: message.text,
            createdAt: message.createdAt,
            attachments: [],
            images: [],
            context: [],
            guest: null,
            attribution: null,
            sender: null,
            intent: "turn_start",
            unread: false,
            rewind: null,
          })
        : ThreadRow.AssistantMessage({
            id: message.id,
            messageId: message.id,
            foldId: null,
            runId: null,
            text: message.text,
            streaming: false,
            createdAt: message.createdAt,
            updatedAt: message.updatedAt,
            status: "completed",
            embedsResult: false,
            canFork: false,
          });
    // Before the first top-level row sent later; a feedback reply follows its own command.
    const at = next.findIndex(
      (candidate) =>
        !("foldId" in candidate && candidate.foldId !== null) &&
        "createdAt" in candidate &&
        candidate.createdAt > message.createdAt,
    );
    if (at === -1) next.push(row);
    else next.splice(at, 0, row);
  }
  feedbackRows.set(rows, { submissions, rows: next });
  return next;
}
