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
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

/**
 * Written after everything a finished run owes, so its items need not be loaded again. Last in
 * the ops, so a pass that stops early leaves the run to be read again.
 */
const runMirroredKey = (runId: string) => `items:${runId}`;

/** Whether the host must load a run's items: it may still owe Linear something. */
export const runNeedsItems = (run: OrchestrationV2Run, mirrored: (key: string) => boolean) =>
  ACTIVE.has(run.status) || !mirrored(runMirroredKey(run.id));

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

  for (const item of snapshot.items) {
    switch (item.type) {
      case "reasoning": {
        const activity = thoughtFromReasoning(item);
        if (activity !== null) emit({ key: `item:${item.id}`, activity });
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
      case "error": {
        // The run's status decides the session's state; a retried error is only progress.
        const message = item.failure.message ?? "The run hit an error.";
        emit({
          key: `item:${item.id}`,
          activity:
            item.retry === undefined
              ? errorActivity(message)
              : thought(`Retrying after a provider error: ${message}`, true),
        });
        break;
      }
      default:
        break;
    }
  }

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

  const runs = [...snapshot.runs].toSorted((a, b) => a.ordinal - b.ordinal);
  const activeRun = runs.some((run) => ACTIVE.has(run.status));
  for (const run of runs) {
    if (run.status === "queued" && run.admissionWait !== undefined) {
      emit({ key: `queued:${run.id}`, activity: thought("Queued: host is busy") });
    }
  }
  const finish = (): ThreadMirror => {
    for (const run of runs) {
      if (!ACTIVE.has(run.status)) emit({ key: runMirroredKey(run.id) });
    }
    return { ops, activeRun, currentWork };
  };
  if (snapshot.mode === "step") return finish();

  // Each run's last non-empty final answer, in one pass over the items.
  const finals = new Map<string, string>();
  for (const item of snapshot.items) {
    if (item.type !== "assistant_message" || item.streaming || item.runId === null) continue;
    const text = item.text.trim();
    if (text !== "") finals.set(item.runId, text);
  }

  // A run withdrawn before it started, or rolled back, did no work to report or to end on.
  const counted = runs.filter(
    (run) =>
      run.status !== "rolled_back" &&
      !((run.status === "cancelled" || run.status === "interrupted") && run.startedAt === null),
  );
  for (const run of counted) {
    if (run.status === "completed") {
      emit({ key: `settle:${run.id}`, activity: response(finals.get(run.id) ?? "Done.") });
    } else if (run.status === "failed") {
      emit({
        key: `runfail:${run.id}`,
        activity: errorActivity("The run failed. See the thread in J4 Code for details."),
      });
    } else if (run.status === "interrupted" || run.status === "cancelled") {
      emit({ key: `stopped:${run.id}`, activity: response("Stopped from J4 Code") });
    }
  }
  // The newest run ends the session once nothing is running or queued. Its own key, so the
  // ending never depends on whether a response was newly written.
  const latest = counted.at(-1);
  const ending =
    activeRun || latest === undefined
      ? undefined
      : latest.status === "completed"
        ? ("done" as const)
        : latest.status === "failed"
          ? ("error" as const)
          : latest.status === "interrupted" || latest.status === "cancelled"
            ? ("stopped" as const)
            : undefined;
  if (latest !== undefined && ending !== undefined) {
    emit({ key: `end:${latest.id}`, state: ending });
  }
  return finish();
}
