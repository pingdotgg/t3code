import { graphemePrefix } from "@t3tools/shared/graphemes";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Notification,
  OrchestrationV2NotificationSource,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadReference,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

type NotificationOutcome = OrchestrationV2Notification["outcome"];

export type BackgroundWork = {
  readonly label?: string | undefined;
} & (
  | { readonly kind: "subagent"; readonly childThreadId?: ThreadId | undefined }
  | { readonly kind: "command"; readonly exitCode?: number | undefined }
  | { readonly kind: "monitor" }
  | { readonly kind: "background_task" }
);

export type BackgroundWorkReport = BackgroundWork & { readonly outcome: NotificationOutcome };

const LABEL_MAX_LENGTH = 80;

export function reportLabel(label: string | undefined): string | undefined {
  const firstLine = label?.trim().split("\n")[0]?.trim();
  if (firstLine === undefined || firstLine.length === 0) return undefined;
  if (firstLine.length <= LABEL_MAX_LENGTH) return firstLine;
  return `${graphemePrefix(firstLine, LABEL_MAX_LENGTH - 1)}…`;
}

const KIND_NOUN: Record<BackgroundWork["kind"], readonly [string, string]> = {
  subagent: ["Subagent", "subagents"],
  command: ["Command", "commands"],
  monitor: ["Monitor", "monitors"],
  background_task: ["Background task", "background tasks"],
};

function outcomeVerb(kind: BackgroundWork["kind"], outcome: NotificationOutcome) {
  switch (outcome) {
    case "failed":
      return "failed";
    case "cancelled":
      return "was stopped";
    case "updated":
      return kind === "monitor" ? "reported new output" : "updated";
    case "completed":
    case "unknown":
      return "finished";
  }
}

function combinedOutcome(outcomes: ReadonlyArray<NotificationOutcome>): NotificationOutcome {
  if (outcomes.includes("failed")) return "failed";
  if (outcomes.includes("cancelled")) return "cancelled";
  if (outcomes.length > 0 && outcomes.every((outcome) => outcome === "completed")) {
    return "completed";
  }
  return outcomes.includes("updated") ? "updated" : "unknown";
}

function exitSuffix(report: BackgroundWorkReport): string {
  return report.kind === "command" && report.exitCode !== undefined
    ? ` (exit ${report.exitCode})`
    : "";
}

function namedReport(report: BackgroundWorkReport, capitalize: boolean, verb?: string): string {
  const noun = KIND_NOUN[report.kind][0];
  const label = reportLabel(report.label);
  const named = `${capitalize ? noun : noun.toLowerCase()}${label === undefined ? "" : ` "${label}"`}`;
  return `${named}${verb === undefined ? "" : ` ${verb}`}${exitSuffix(report)}`;
}

const OUTCOME_GROUPS = ["failed", "cancelled", "updated", "completed"] as const;

function groupVerb(group: (typeof OUTCOME_GROUPS)[number], count: number): string {
  switch (group) {
    case "failed":
      return "failed";
    case "cancelled":
      return count === 1 ? "was stopped" : "were stopped";
    case "updated":
      return "updated";
    case "completed":
      return "finished";
  }
}

function joinNames(names: ReadonlyArray<string>): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function reportsSummary(
  reports: readonly [BackgroundWorkReport, ...ReadonlyArray<BackgroundWorkReport>],
): string {
  const [first] = reports;
  if (reports.length === 1) {
    const label = reportLabel(first.label);
    const noun = KIND_NOUN[first.kind][0];
    return `${noun}${label === undefined ? "" : ` "${label}"`} ${outcomeVerb(first.kind, first.outcome)}${exitSuffix(first)}`;
  }
  const groups = OUTCOME_GROUPS.flatMap((group) => {
    const count = reports.filter(
      (report) => (report.outcome === "unknown" ? "completed" : report.outcome) === group,
    ).length;
    return count === 0 ? [] : [{ group, count }];
  });
  if (reports.length > 3 || reports.every((report) => reportLabel(report.label) === undefined)) {
    const kinds = new Set(reports.map((report) => report.kind));
    const [noun, nouns] = kinds.size === 1 ? KIND_NOUN[first.kind] : KIND_NOUN.background_task;
    return joinNames(
      groups.map(
        ({ group, count }, index) =>
          `${count}${index === 0 ? ` ${count === 1 ? noun.toLowerCase() : nouns}` : ""} ${groupVerb(group, count)}`,
      ),
    );
  }
  if (groups.length > 1) {
    return joinNames(
      reports.map((report, index) =>
        namedReport(report, index === 0, outcomeVerb(report.kind, report.outcome)),
      ),
    );
  }
  return `${joinNames(reports.map((report, index) => namedReport(report, index === 0)))} ${groupVerb(groups[0]!.group, reports.length)}`;
}

function reportsSource(
  reports: readonly [BackgroundWorkReport, ...ReadonlyArray<BackgroundWorkReport>],
): OrchestrationV2NotificationSource {
  const [first, ...rest] = reports;
  if (rest.some((report) => report.kind !== first.kind)) return { kind: "background_task" };
  switch (first.kind) {
    case "subagent":
      return rest.length === 0 && first.childThreadId !== undefined
        ? { kind: "subagent", childThreadId: first.childThreadId }
        : { kind: "subagent" };
    case "command":
      return { kind: "command", commandCount: reports.length };
    case "monitor":
    case "background_task":
      return { kind: first.kind };
  }
}

export function backgroundWorkNotification(
  reports: readonly [BackgroundWorkReport, ...ReadonlyArray<BackgroundWorkReport>],
): OrchestrationV2Notification;
export function backgroundWorkNotification(
  reports: ReadonlyArray<BackgroundWorkReport>,
): OrchestrationV2Notification | null;
export function backgroundWorkNotification(
  reports: ReadonlyArray<BackgroundWorkReport>,
): OrchestrationV2Notification | null {
  const [first, ...rest] = reports;
  if (first === undefined) return null;
  const outcome = combinedOutcome(reports.map((report) => report.outcome));
  const command = rest.length === 0 && first.kind === "command" ? first.label?.trim() : undefined;
  // A lone subagent's thread is the source's own.
  const threads =
    rest.length === 0
      ? []
      : reports.flatMap((report): Array<OrchestrationV2ThreadReference> => {
          if (report.kind !== "subagent" || report.childThreadId === undefined) return [];
          const title = reportLabel(report.label);
          return [{ threadId: report.childThreadId, ...(title === undefined ? {} : { title }) }];
        });
  return {
    source: reportsSource([first, ...rest]),
    outcome,
    summary: reportsSummary([first, ...rest]),
    ...(threads.length === 0 ? {} : { threads }),
    ...(command && command !== reportLabel(command) ? { detail: command } : {}),
  };
}

function delegatedTaskReport(
  task: OrchestrationV2Subagent | undefined,
): Extract<BackgroundWorkReport, { readonly kind: "subagent" }> {
  const outcome: NotificationOutcome =
    task?.status === "failed"
      ? "failed"
      : task?.status === "cancelled" || task?.status === "interrupted"
        ? "cancelled"
        : task?.status === "completed"
          ? "completed"
          : "unknown";
  return {
    kind: "subagent",
    label: task?.title?.trim() || task?.prompt,
    outcome,
    ...(task?.childThreadId == null ? {} : { childThreadId: task.childThreadId }),
  };
}

function delegatedCompletionNotification(
  completion: NonNullable<OrchestrationV2ConversationMessage["delegatedCompletion"]>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
): OrchestrationV2Notification {
  const taskIds = completion.taskIds;
  const reports = taskIds.map((taskId) =>
    delegatedTaskReport(tasks.find((task) => task.id === taskId)),
  );
  const delegatedByRun = tasks.filter(
    (task) => task.origin === "app_owned" && task.runId === completion.parentRunId,
  ).length;
  const outcome = combinedOutcome(reports.map((report) => report.outcome));
  const verb = outcome === "failed" ? "failed" : outcome === "cancelled" ? "stopped" : "finished";
  const groupOf = ({ outcome }: BackgroundWorkReport) =>
    outcome === "unknown" ? "completed" : outcome;
  // In the order the summary names them, so tasks that share a title keep their own.
  const namedTaskIds = OUTCOME_GROUPS.flatMap((group) =>
    taskIds.filter((_, index) => groupOf(reports[index]!) === group),
  );
  const threads = namedTaskIds.flatMap((taskId): Array<OrchestrationV2ThreadReference> => {
    const task = tasks.find((candidate) => candidate.id === taskId);
    const title = reportLabel(task?.title?.trim() || task?.prompt);
    const named = title === undefined ? {} : { title };
    if (task?.childThreadId != null) return [{ threadId: task.childThreadId, ...named }];
    if (task?.remoteChild === undefined) return [];
    const { environmentId, threadId } = task.remoteChild;
    return [{ environmentId, threadId, ...named }];
  });
  const [only] = reports;
  if (reports.length === 1 && only !== undefined) {
    const label = reportLabel(only.label);
    return {
      source: {
        kind: "delegated_task",
        taskIds,
        ...(only.childThreadId === undefined ? {} : { childThreadId: only.childThreadId }),
      },
      outcome,
      summary: `Delegated task${label === undefined ? "" : ` "${label}"`} ${verb}`,
      ...(only.childThreadId === undefined && threads.length > 0 ? { threads } : {}),
    };
  }
  const groups = OUTCOME_GROUPS.flatMap((group) => {
    const members = reports.filter((report) => groupOf(report) === group);
    const labels = members.flatMap((report) => reportLabel(report.label) ?? []);
    return members.length === 0 ? [] : [{ group, count: members.length, labels }];
  });
  const partial = delegatedByRun > taskIds.length;
  const count = partial ? `${taskIds.length} of ${delegatedByRun}` : `${taskIds.length}`;
  const summary =
    groups.length > 1
      ? `${partial ? `${count} delegated tasks: ` : ""}${joinNames(
          groups.map(({ group, count: n, labels }, index) => {
            const subject =
              index === 0 && !partial ? ` delegated ${n === 1 ? "task" : "tasks"}` : "";
            return `${n}${subject} ${groupVerb(group, n)}${labels.length === 0 ? "" : ` (${labels.join(", ")})`}`;
          }),
        )}`
      : `${count} delegated tasks ${verb}${groups[0]?.labels.length ? `: ${groups[0].labels.join(", ")}` : ""}`;
  return {
    source: { kind: "delegated_task", taskIds },
    outcome,
    summary,
    ...(threads.length === 0 ? {} : { threads }),
  };
}

/** The part of a queued prompt's timeline item that its message decides. */
export function messagePromptFields(message: OrchestrationV2ConversationMessage) {
  return {
    type: "user_message" as const,
    messageId: message.id,
    inputIntent: "queued_turn" as const,
    text: message.text,
    attachments: message.attachments,
    createdBy: message.createdBy,
    creationSource: message.creationSource,
    ...(message.context === undefined ? {} : { context: message.context }),
    ...(message.scheduledTaskId === undefined ? {} : { scheduledTaskId: message.scheduledTaskId }),
    ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
    ...(message.idleCompaction === undefined ? {} : { idleCompaction: message.idleCompaction }),
  };
}

/** Leaves out an update's sections and approval batch, which repeat its text and only its message needs. */
function timelineSource(
  source: OrchestrationV2Notification["source"],
): OrchestrationV2Notification["source"] {
  if (source.kind !== "monitor" || source.pullRequest === undefined) return source;
  const { approvalBatch: _approvalBatch, ...monitor } = source;
  const { section: _section, ...pullRequest } = source.pullRequest;
  return {
    ...monitor,
    pullRequest,
    ...(source.otherPullRequests === undefined
      ? {}
      : { otherPullRequests: source.otherPullRequests.map(({ section: _, ...stamp }) => stamp) }),
  };
}

export function notificationTurnItem(
  item: OrchestrationV2TurnItem,
  message: Pick<OrchestrationV2ConversationMessage, "notification" | "delegatedCompletion">,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
): OrchestrationV2TurnItem {
  if (item.type !== "user_message") return item;
  const notification =
    message.delegatedCompletion === undefined
      ? message.notification
      : delegatedCompletionNotification(message.delegatedCompletion, tasks);
  if (notification === undefined) return item;
  const {
    type: _type,
    messageId: _messageId,
    inputIntent: _inputIntent,
    text: _text,
    attachments: _attachments,
    createdBy: _createdBy,
    creationSource: _creationSource,
    scheduledTaskId: _scheduledTaskId,
    modelSwitch: _modelSwitch,
    ...base
  } = item;
  return {
    ...base,
    type: "notification",
    ...notification,
    source: timelineSource(notification.source),
  };
}

/** Undoes `notificationTurnItem`, for a message that still has to reach the agent. */
export function notificationPromptItem(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "notification" }>,
  message: OrchestrationV2ConversationMessage,
): Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> {
  const {
    type: _type,
    source: _source,
    sourceRunId: _sourceRunId,
    outcome: _outcome,
    summary: _summary,
    detail: _detail,
    detailTruncated: _detailTruncated,
    threads: _threads,
    ...base
  } = item;
  return { ...base, ...messagePromptFields(message) };
}
