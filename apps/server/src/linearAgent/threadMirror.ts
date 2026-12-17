/** Pure: what a thread's state still owes Linear, given the keys already mirrored. */
import type {
  LinearAgentSessionState,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type { AgentPlanItem } from "@t3tools/issue-tracker-linear/server/LinearAgentApi";

import {
  actionFromItem,
  approvalOptions,
  errorActivity,
  planFromMarkdown,
  planFromTodos,
  response,
  selectActivity,
  thought,
  thoughtFromReasoning,
  type MappedActivity,
} from "./activityMapping.ts";
import type { PendingElicitation } from "./LinearAgentStore.ts";

export interface ThreadSnapshot {
  readonly threadId: string;
  /** A chat answers with its own final message; a pipeline step leaves that to the run. */
  readonly mode: "chat" | "step";
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  /** Ordered by ordinal. */
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly requests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  /** What the session already waits on, to notice an answer given in J4. */
  readonly pending: ReadonlyArray<PendingElicitation>;
}

export interface MirrorOp {
  /** The cursor row; the op is emitted only while it is new. */
  readonly key: string;
  readonly activity?: MappedActivity;
  readonly plan?: ReadonlyArray<AgentPlanItem>;
  readonly pending?: PendingElicitation;
  readonly clearPending?: string;
  readonly state?: LinearAgentSessionState;
}

export interface ThreadMirror {
  readonly ops: ReadonlyArray<MirrorOp>;
  readonly activeRun: boolean;
  /** The tool or step in progress, for the "still working" note. */
  readonly currentWork: string | null;
}

const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** The only item types the mirror reads; the host loads no others. */
export const MIRRORED_ITEM_TYPES = [
  "reasoning",
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "todo_list",
  "proposed_plan",
  "approval_request",
  "user_input_request",
  "error",
  "assistant_message",
  "user_message",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

/**
 * Written after everything a finished run owes, so its items need not be loaded again. Last in
 * the ops, so a pass that stops early leaves the run to be read again.
 */
const runMirroredKey = (runId: string) => `items:${runId}`;

/**
 * Every key a finished run leaves behind. Marking them stands for having mirrored the run, when
 * the keys themselves were pruned and the run must not be posted again.
 */
export const finishedRunKeys = (runId: string) => [
  runMirroredKey(runId),
  `settle:${runId}`,
  `runfail:${runId}`,
  `stopped:${runId}`,
  `end:${runId}`,
  `queued:${runId}`,
];

/** Whether the host must load a run's items: it may still owe Linear something. */
export const runNeedsItems = (run: OrchestrationV2Run, mirrored: (key: string) => boolean) =>
  ACTIVE.has(run.status) || !mirrored(runMirroredKey(run.id));

/**
 * Typed by a person in J4. Text from Linear (the launch prompt, "Follow-up from Linear") is
 * created by `system`; agents, scheduled tasks, linked environments and idle compaction are not
 * the person either.
 */
const typedInJ4 = (item: Extract<OrchestrationV2TurnItem, { type: "user_message" }>) =>
  item.createdBy === "user" &&
  item.scheduledTaskId === undefined &&
  item.senderThreadId === undefined &&
  item.linkedSender === undefined &&
  item.workflowScript !== true &&
  item.idleCompaction === undefined;

/** A message typed in J4, shown in Linear with its source; `thought` clips a long one with a note. */
const userMessageActivity = (text: string): MappedActivity =>
  thought(`**From J4 Code:**\n\n${text.trim()}`);

function questionBody(item: Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>) {
  return item.questions
    .map((question) =>
      question.header ? `**${question.header}**\n${question.question}` : question.question,
    )
    .join("\n\n");
}

export function computeThreadMirror(
  snapshot: ThreadSnapshot,
  mirrored: (key: string) => boolean,
): ThreadMirror {
  const ops: MirrorOp[] = [];
  const emit = (op: MirrorOp) => {
    if (!mirrored(op.key)) ops.push(op);
  };
  let currentWork: string | null = null;
  const runRequests = new Map<string, OrchestrationV2RuntimeRequest>(
    snapshot.requests.map((request) => [request.id, request]),
  );

  const runs = [...snapshot.runs].toSorted((a, b) => a.ordinal - b.ordinal);
  const activeRun = runs.some((run) => ACTIVE.has(run.status));

  // Answered in J4 first: its state change must not land after a later ending.
  const answered = new Set<string>();
  for (const pending of snapshot.pending) {
    if (pending.requestId === undefined || pending.threadId !== snapshot.threadId) continue;
    const request = runRequests.get(pending.requestId);
    if (request !== undefined && request.status !== "pending" && !answered.has(pending.requestId)) {
      answered.add(pending.requestId);
      emit({
        key: `answered:${pending.requestId}`,
        activity: thought("Answered in J4 Code"),
        clearPending: pending.requestId,
        state: "working",
      });
    }
  }

  // Each run's last non-empty final answer, in one pass over the items.
  const finals = new Map<string, string>();
  for (const item of snapshot.items) {
    if (item.type !== "assistant_message" || item.streaming || item.runId == null) continue;
    const text = item.text.trim();
    if (text !== "") finals.set(item.runId, text);
  }

  // A run withdrawn before it started, or rolled back, did no work to report or to end on.
  const counted = new Set(
    runs.filter(
      (run) =>
        run.status !== "rolled_back" &&
        !((run.status === "cancelled" || run.status === "interrupted") && run.startedAt === null),
    ),
  );
  // The newest run ends the session once nothing is running or queued, with the state of the
  // newest run that did work. Keyed by the newest run of all, so a run withdrawn after a reopen
  // still ends it, and the ending never depends on whether a response was newly written.
  const newest = runs.at(-1);
  const latest = runs.findLast((run) => counted.has(run));
  const ending = activeRun
    ? undefined
    : latest === undefined || latest.status === "completed"
      ? ("done" as const)
      : latest.status === "failed"
        ? ("error" as const)
        : latest.status === "interrupted" || latest.status === "cancelled"
          ? ("stopped" as const)
          : undefined;

  /** What a run that is no longer active owes: its ending, then the key that marks it read. */
  const endRun = (run: OrchestrationV2Run) => {
    if (ACTIVE.has(run.status)) return;
    if (snapshot.mode === "chat") {
      if (!counted.has(run)) {
        // Withdrawn or rolled back: nothing to report.
      } else if (run.status === "completed") {
        emit({ key: `settle:${run.id}`, activity: response(finals.get(run.id) ?? "Done.") });
      } else if (run.status === "failed") {
        emit({
          key: `runfail:${run.id}`,
          activity: errorActivity("The run failed. See the thread in J4 Code for details."),
        });
      } else if (run.status === "interrupted" || run.status === "cancelled") {
        emit({ key: `stopped:${run.id}`, activity: response("Stopped from J4 Code") });
      }
      if (run === newest && ending !== undefined) emit({ key: `end:${run.id}`, state: ending });
    }
    emit({ key: runMirroredKey(run.id) });
  };

  // A run ends right after its own last item, so a backfill of several runs reads in order. A run
  // without items ends where the run before it did.
  const lastItemOf = new Map<string | null, number>();
  for (const [index, item] of snapshot.items.entries()) lastItemOf.set(item.runId ?? null, index);
  const endsAfter = new Map<number, OrchestrationV2Run[]>();
  let anchor = -1;
  for (const run of runs) {
    anchor = Math.max(anchor, lastItemOf.get(run.id) ?? -1);
    const group = endsAfter.get(anchor);
    if (group === undefined) endsAfter.set(anchor, [run]);
    else group.push(run);
  }
  const flushAfter = (index: number) => {
    for (const run of endsAfter.get(index) ?? []) endRun(run);
  };

  // Ephemeral thoughts only show progress, and Linear replaces each with the next activity: a
  // finished run's would only hold up its backfill behind the outbox's ephemeral gap.
  const activeRunIds = new Set(runs.filter((run) => ACTIVE.has(run.status)).map((run) => run.id));
  const emitProgress = (item: OrchestrationV2TurnItem, activity: MappedActivity) => {
    if (item.runId == null ? activeRun : activeRunIds.has(item.runId)) {
      emit({ key: `item:${item.id}`, activity });
    }
  };

  flushAfter(-1);
  for (const [index, item] of snapshot.items.entries()) {
    switch (item.type) {
      case "reasoning": {
        const activity = thoughtFromReasoning(item);
        if (activity !== null) emitProgress(item, activity);
        break;
      }
      case "command_execution":
      case "file_change":
      case "file_search":
      case "web_search":
      case "dynamic_tool": {
        const activity = actionFromItem(item);
        if (activity !== null) emit({ key: `item:${item.id}`, activity });
        else if (item.status === "running" || item.status === "pending") {
          currentWork = item.title?.trim() || item.type.replace("_", " ");
        }
        break;
      }
      case "todo_list": {
        // A pipeline's plan is its own steps; a step's todos would replace it.
        if (snapshot.mode === "step") break;
        const steps = planFromTodos(item.steps);
        const fingerprint = item.steps.map((step) => `${step.id}:${step.status}`).join(",");
        if (steps.length > 0) emit({ key: `plan:${item.planId}:${fingerprint}`, plan: steps });
        break;
      }
      case "proposed_plan": {
        if (snapshot.mode === "step") break;
        if (!item.streaming && item.markdown.trim() !== "") {
          emit({
            key: `plan:${item.planId}:md:${item.markdown.length}`,
            plan: planFromMarkdown(item.markdown),
          });
        }
        break;
      }
      case "approval_request": {
        const request = runRequests.get(item.requestId);
        if (request !== undefined && request.status !== "pending") break;
        if (item.status === "completed") break;
        const options = approvalOptions(item.options);
        const body = [item.prompt ?? "Approval needed.", item.reason].filter(Boolean).join("\n\n");
        emit({
          key: `req:${item.requestId}`,
          activity: selectActivity(body, options),
          pending: {
            kind: "approval",
            requestId: item.requestId,
            threadId: snapshot.threadId,
            options,
          },
          state: "awaiting-input",
        });
        break;
      }
      case "user_input_request": {
        const request = runRequests.get(item.requestId);
        if (request !== undefined && request.status !== "pending") break;
        if (item.status === "completed" || item.questionAnswer !== undefined) break;
        const first = item.questions[0];
        const options = (first?.options ?? []).map((option) => ({
          label: option.label,
          value: option.value ?? option.label,
        }));
        const body = questionBody(item);
        emit({
          key: `req:${item.requestId}`,
          activity:
            options.length > 0
              ? selectActivity(body, options)
              : { content: { type: "elicitation", body } },
          pending: {
            kind: "input",
            requestId: item.requestId,
            threadId: snapshot.threadId,
            questionId: first?.id,
            options,
          },
          state: "awaiting-input",
        });
        break;
      }
      case "user_message": {
        if (snapshot.mode === "step" || !typedInJ4(item)) break;
        if (item.text.trim() !== "") {
          emit({ key: `item:${item.id}`, activity: userMessageActivity(item.text) });
        }
        break;
      }
      case "error": {
        // The run's status decides the session's state; a retried error is only progress.
        const message = item.failure.message ?? "The run hit an error.";
        if (item.retry === undefined) {
          emit({ key: `item:${item.id}`, activity: errorActivity(message) });
        } else {
          emitProgress(item, thought(`Retrying after a provider error: ${message}`, true));
        }
        break;
      }
      default:
        break;
    }
    flushAfter(index);
  }

  for (const run of runs) {
    if (run.status === "queued" && run.admissionWait !== undefined) {
      emit({ key: `queued:${run.id}`, activity: thought("Queued: host is busy") });
    }
  }
  return { ops, activeRun, currentWork };
}
