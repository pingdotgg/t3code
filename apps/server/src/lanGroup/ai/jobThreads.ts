import {
  ThreadId,
  type LanGroupAttachment,
  type LanGroupJob,
  type LanGroupJobMessage,
  type LanGroupJobQuestion,
  type LanGroupJobRequest,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/** What the tools a job's thread calls read about the job: the one it works on now. */
export class LanGroupJobThreads extends Context.Service<
  LanGroupJobThreads,
  {
    /** The job the thread is working on now (running, newest round), or null. */
    readonly runningJob: (threadId: ThreadId) => Effect.Effect<LanGroupJob | null>;
  }
>()("t3/lanGroup/ai/jobThreads/LanGroupJobThreads") {}

/** Threads started for group jobs carry this prefix, so tools can tell them apart cheaply. */
export const LAN_GROUP_JOB_THREAD_PREFIX = "thread:lan-group-job:";

export const jobThreadId = (jobId: string) =>
  ThreadId.make(`${LAN_GROUP_JOB_THREAD_PREFIX}${jobId}`);

const kib = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** The group's files a message could not pass on as images, named so the AI knows of them. */
export function namedFilesNote(named: ReadonlyArray<LanGroupAttachment>): string {
  if (named.length === 0) return "";
  return [
    "",
    "",
    "Files sent with this in the group (not attached here; ask in the group if you need them):",
    ...named.map((file) => `- ${file.name} (${file.mimeType}, ${kib(file.bytes)})`),
  ].join("\n");
}

/** What a failed task's thread is told when someone retries it there. */
export function retryPrompt(job: LanGroupJob): string {
  return [
    `${job.requestedBy.name} asked to retry "${job.task.title}" (round ${job.round + 1}). The last round stopped before it was done.`,
    "",
    "Continue from where it stopped. When the work is done, commit, push and open or update the pull request. Then end your turn with a short summary of what changed.",
  ].join("\n");
}

/** A reply to the task's progress card, as a user message in the job's thread. */
export function groupMessageText(
  message: LanGroupJobMessage,
  named: ReadonlyArray<LanGroupAttachment>,
): string {
  return `${message.from.name}在群里说：${message.text}${namedFilesNote(named)}`;
}

type ApprovalItem = Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>;
type QuestionItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>;

const APPROVAL_TITLES: Record<ApprovalItem["requestKind"], string> = {
  command: "Run a command",
  "file-read": "Read files",
  "file-change": "Change files",
  "mcp-elicitation": "Answer a tool's form",
  permission: "Use a permission",
};

/**
 * A thread request a person can settle from the group: an approval or questions it can still
 * take an answer to. Sign-ins and tool calls stay in the thread.
 */
export const isMirrorable = (request: OrchestrationV2RuntimeRequest) =>
  request.status === "pending" &&
  request.kind !== "auth_refresh" &&
  request.kind !== "dynamic_tool_call" &&
  request.responseCapability.type !== "not_resumable";

const simplifyQuestion = (question: OrchestrationV2UserInputQuestion): LanGroupJobQuestion => ({
  id: question.id,
  question:
    question.header.trim() === question.question.trim()
      ? question.question
      : `${question.header}: ${question.question}`,
  options: question.options.map((option) => option.label),
  multiSelect: question.multiSelect ?? false,
  allowCustom: question.allowCustomAnswer ?? question.options.length === 0,
});

/** The group's view of a thread request; null while the thread has not shown its questions. */
export function requestContent(
  request: OrchestrationV2RuntimeRequest,
  item: OrchestrationV2TurnItem | undefined,
): Pick<LanGroupJobRequest, "kind" | "title" | "detail" | "questions"> | null {
  if (request.kind === "user_input") {
    if (item?.type !== "user_input_request") return null;
    return {
      kind: "question",
      title: "",
      detail: "",
      questions: item.questions.map(simplifyQuestion),
    };
  }
  const approval = item?.type === "approval_request" ? item : undefined;
  const kind = approval?.requestKind ?? request.kind;
  const title =
    approval?.prompt?.trim() ||
    (kind in APPROVAL_TITLES
      ? APPROVAL_TITLES[kind as ApprovalItem["requestKind"]]
      : APPROVAL_TITLES.permission);
  const detail = [
    approval?.reason?.trim() ?? "",
    approval?.appName === undefined ? "" : `App: ${approval.appName}`,
  ]
    .filter((line) => line !== "")
    .join("\n");
  return { kind: "approval", title, detail, questions: [] };
}

/**
 * Answers from the group in the form the thread's questions take: an offered option by its value,
 * typed text only where the question takes it. Null when a question is left unanswered.
 */
export function providerAnswers(
  item: QuestionItem,
  answers: Readonly<Record<string, ReadonlyArray<string>>>,
): Record<string, string | ReadonlyArray<string>> | null {
  const result: Record<string, string | ReadonlyArray<string>> = {};
  for (const question of item.questions) {
    const picked = (answers[question.id] ?? []).flatMap((answer) => {
      const text = answer.trim();
      const option = question.options.find((entry) => entry.label === text);
      if (option !== undefined) return [option.value ?? option.label];
      const custom = question.allowCustomAnswer ?? question.options.length === 0;
      return custom && text !== "" ? [text] : [];
    });
    if (picked.length === 0) return null;
    result[question.id] = question.multiSelect === true ? picked : picked[0]!;
  }
  return result;
}
