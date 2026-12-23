import { type RunId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2DelegatedTaskActivity,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as DelegatedTaskProcessEvidence from "./DelegatedTaskProcessEvidence.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const OUTPUT_TAIL_CHARS = 400;
const LABEL_CHARS = 160;

export interface DelegatedTaskWork {
  readonly reason: "command" | "background_task" | "child_task";
  readonly label: string;
  readonly sinceMs: number;
}

export interface DelegatedTaskActivityInput {
  readonly nowMs: number;
  /** Null when stall detection is off. */
  readonly thresholdMs: number | null;
  readonly lastProgressAtMs: number;
  readonly previousProgressAtMs?: number | undefined;
  readonly progressSource?: OrchestrationV2DelegatedTaskActivity["progressSource"];
  readonly stop?:
    | { readonly unresponsiveAt: DateTime.Utc | undefined; readonly answered: boolean }
    | undefined;
  readonly blocked: { readonly reason: "question" | "approval"; readonly sinceMs: number } | null;
  /** Work the child is waiting on, most relevant first. */
  readonly work: ReadonlyArray<DelegatedTaskWork>;
  /** Latest progress of work nested under the child, such as a grandchild's output. */
  readonly nestedProgressAtMs: ReadonlyArray<number>;
  /** OS-level evidence from the provider's process tree. */
  readonly process?: {
    readonly sampledAtMs: number;
    /** When the tree last used CPU. */
    readonly progressAtMs?: number | undefined;
    /** A process attributable to a tool in this thread. */
    readonly command?: DelegatedTaskWork | undefined;
  };
}

export interface DelegatedTaskActivityResult {
  readonly progressSource?: OrchestrationV2DelegatedTaskActivity["progressSource"];
  readonly evidence: NonNullable<OrchestrationV2DelegatedTaskActivity["evidence"]>;
  readonly state: OrchestrationV2DelegatedTaskActivity["state"];
  readonly reason?: OrchestrationV2DelegatedTaskActivity["reason"];
  readonly label?: string;
  readonly sinceMs: number;
  readonly lastProgressAtMs: number;
}

/**
 * Pure activity rules. Output, events, or nested progress inside the threshold keep a task
 * active; a question or approval is never quiet; a threshold of null never reports quiet.
 */
export function deriveDelegatedTaskActivity(
  input: DelegatedTaskActivityInput,
): DelegatedTaskActivityResult {
  const lastProgressAtMs = Math.max(
    input.lastProgressAtMs,
    ...input.nestedProgressAtMs,
    input.process?.progressAtMs ?? 0,
  );
  const progressSource =
    input.process?.progressAtMs === lastProgressAtMs
      ? "process_cpu"
      : input.nestedProgressAtMs.includes(lastProgressAtMs)
        ? "child_task"
        : input.progressSource;
  if (input.blocked !== null) {
    return {
      state: "waiting",
      evidence: { kind: "dependency" },
      reason: input.blocked.reason,
      sinceMs: input.blocked.sinceMs,
      lastProgressAtMs,
      progressSource,
    };
  }
  const stale = input.thresholdMs !== null && input.nowMs - lastProgressAtMs >= input.thresholdMs;
  if (input.stop?.unresponsiveAt !== undefined && !input.stop.answered) {
    return {
      state: stale ? "quiet" : "waiting",
      evidence: {
        kind: "stop_unresponsive",
        detectedAt: DateTime.formatIso(input.stop.unresponsiveAt),
      },
      sinceMs: stale ? lastProgressAtMs : DateTime.toEpochMillis(input.stop.unresponsiveAt),
      lastProgressAtMs,
      progressSource,
    };
  }
  // The process is attributed to the thread, not to a particular command item.
  // Never certify a different command by borrowing its label or its output.
  const process = input.process;
  const primary = process?.command ?? input.work[0];
  const evidence: DelegatedTaskActivityResult["evidence"] =
    process?.command !== undefined
      ? {
          kind: "command_process",
          firstSeenAt: DateTime.formatIso(DateTime.makeUnsafe(process.command.sinceMs)),
          sampledAt: DateTime.formatIso(DateTime.makeUnsafe(process.sampledAtMs)),
        }
      : primary === undefined
        ? {
            kind:
              input.previousProgressAtMs !== undefined &&
              lastProgressAtMs > input.previousProgressAtMs
                ? "progress"
                : "unknown",
          }
        : { kind: primary.reason === "command" ? "command_record" : "dependency" };
  return {
    state: stale ? "quiet" : primary === undefined ? "active" : "waiting",
    evidence,
    ...(primary === undefined ? {} : { reason: primary.reason, label: primary.label }),
    sinceMs: stale || primary === undefined ? lastProgressAtMs : primary.sinceMs,
    lastProgressAtMs,
    progressSource,
  };
}

export interface DelegatedTaskEvaluation extends DelegatedTaskActivityResult {
  readonly thresholdMs: number | null;
  /** The child still has live work, so a quiet state is worth a wake. */
  readonly open: boolean;
  readonly childRunId: RunId | null;
  readonly outputTail: string | undefined;
}

const truncate = (text: string) =>
  text.length > LABEL_CHARS ? `${text.slice(0, LABEL_CHARS - 1)}…` : text;

export class DelegatedTaskActivity extends Context.Service<
  DelegatedTaskActivity,
  {
    readonly evaluate: (
      thread: OrchestrationV2ThreadShell,
      task?: OrchestrationV2Subagent,
    ) => Effect.Effect<DelegatedTaskEvaluation | undefined>;
  }
>()("t3/orchestration-v2/DelegatedTaskActivity") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const outputs = yield* CommandOutputHub.CommandOutputHub;
  const settings = yield* ServerSettings.ServerSettingsService;
  const processes = yield* DelegatedTaskProcessEvidence.DelegatedTaskProcessEvidence;

  const read = Effect.fnUntraced(function* (
    child: OrchestrationV2ThreadShell,
    task?: OrchestrationV2Subagent,
  ) {
    // A live shell carries only the observation for its current run. The parent's
    // durable task row can outlive a run while background work is still open.
    const previous = child.workActivity;
    const previousMs = previous === undefined ? undefined : Date.parse(previous.lastProgressAt);
    const taskMs =
      task?.lastProgressAt === undefined ? undefined : DateTime.toEpochMillis(task.lastProgressAt);
    const floorMs = Math.max(previousMs ?? 0, taskMs ?? 0);
    const nowMs = yield* Effect.map(DateTime.now, DateTime.toEpochMillis);
    const preferences = yield* settings.getSettings;
    const configured = Duration.toMillis(preferences.delegatedTaskStallThreshold);
    const thresholdMs = configured > 0 ? configured : null;

    let progressAtMs = DateTime.toEpochMillis(child.updatedAt);
    let progressSource: OrchestrationV2DelegatedTaskActivity["progressSource"] = "thread_update";
    const observeProgress = (
      atMs: number,
      source: NonNullable<OrchestrationV2DelegatedTaskActivity["progressSource"]>,
    ) => {
      if (atMs >= progressAtMs) {
        progressAtMs = atMs;
        progressSource = source;
      }
    };
    const output = yield* outputs.latestOutput(child.id, OUTPUT_TAIL_CHARS);
    if (output !== undefined) observeProgress(output.atMs, "command_output");

    const work: Array<DelegatedTaskWork> = [];
    let outputTail: string | undefined;
    const runless =
      child.activeRunId === null &&
      child.activityRunStatus != null &&
      isProviderNativeSubagentThread(child);
    const commandRunId =
      child.activeRunId ??
      (child.activityRunStatus === "waiting" && !runless ? child.latestRunId : null);
    if (commandRunId !== null || runless) {
      const { turnItems } = yield* projections.getThreadRecords(child.id, ["turnItems"], {
        ...(commandRunId === null ? {} : { turnItemRunId: commandRunId }),
        turnItemTypes: ["command_execution"],
        turnItemStatuses: ["pending", "running", "waiting"],
      });
      for (const item of turnItems) {
        if (
          item.type !== "command_execution" ||
          item.monitor === true ||
          item.runId !== commandRunId
        )
          continue;
        if (item.status !== "running" && item.status !== "waiting" && item.status !== "pending") {
          continue;
        }
        const startedMs = DateTime.toEpochMillis(item.startedAt ?? item.updatedAt);
        if (
          runless &&
          child.activityRunStartedAt != null &&
          startedMs < DateTime.toEpochMillis(child.activityRunStartedAt)
        )
          continue;
        const label = truncate(item.input.trim());
        work.push({ reason: "command", label, sinceMs: startedMs });
        // The hub also retains finished commands. Never attach an earlier command's
        // output to a quiet turn or to a different running command.
        if (work.length === 1 && output?.itemId === item.id && output.tail !== "") {
          outputTail = output.tail;
        }
        observeProgress(DateTime.toEpochMillis(item.updatedAt), "command_update");
      }
    }

    let holdsWork = child.activeRunId !== null || child.activityRunStatus != null;
    let needsUserActionSinceMs: number | undefined;
    for (const background of child.pendingBackgroundTasks ?? []) {
      if (background.needsUserAction === true) {
        const askedMs =
          background.needsUserActionAt === undefined
            ? undefined
            : Date.parse(background.needsUserActionAt);
        needsUserActionSinceMs = Math.min(
          needsUserActionSinceMs ?? nowMs,
          askedMs !== undefined && Number.isFinite(askedMs) ? askedMs : nowMs,
        );
      }
      if (!backgroundWorkHoldsCompletion([background])) continue;
      holdsWork = true;
      const startedMs =
        background.startedAt === undefined ? undefined : Date.parse(background.startedAt);
      if (startedMs !== undefined && Number.isFinite(startedMs))
        observeProgress(startedMs, "background_task");
      work.push({
        reason: "background_task",
        label: truncate(background.description ?? background.command ?? background.taskId),
        sinceMs: startedMs !== undefined && Number.isFinite(startedMs) ? startedMs : nowMs,
      });
    }

    const nested: Array<number> = [];
    const { subagents } = yield* projections.getThreadRecords(child.id, ["subagents"], {
      subagentStatuses: ["pending", "running", "waiting"],
    });
    for (const grandchildTask of subagents) {
      if (
        grandchildTask.childThreadId === null ||
        !isOrchestrationV2WorkActive(grandchildTask.status)
      ) {
        continue;
      }
      const grandchild = yield* projections.getThreadShell(grandchildTask.childThreadId);
      if (grandchild === null) continue;
      holdsWork = true;
      const grandchildOutput = yield* outputs.latestOutput(grandchild.id, 0);
      nested.push(
        Math.max(
          DateTime.toEpochMillis(grandchild.updatedAt),
          grandchildOutput?.atMs ?? 0,
          grandchildTask.lastProgressAt === undefined
            ? 0
            : DateTime.toEpochMillis(grandchildTask.lastProgressAt),
        ),
      );
      work.push({
        reason: "child_task",
        label: truncate(grandchildTask.title?.trim() || grandchildTask.prompt),
        sinceMs: DateTime.toEpochMillis(grandchildTask.startedAt ?? grandchildTask.updatedAt),
      });
    }

    const pending = child.pendingRuntimeRequest;
    const blocked =
      pending !== null && pending.kind !== "dynamic_tool_call"
        ? {
            reason: pending.kind === "user_input" ? ("question" as const) : ("approval" as const),
            sinceMs: DateTime.toEpochMillis(pending.createdAt),
          }
        : needsUserActionSinceMs !== undefined
          ? { reason: "question" as const, sinceMs: needsUserActionSinceMs }
          : null;

    let stop: DelegatedTaskActivityInput["stop"];
    const runId = child.activeRunId ?? child.latestRunId;
    if (child.latestRunStopRequested && runId !== null) {
      const { turnItems } = yield* projections.getThreadRecords(child.id, ["turnItems"], {
        turnItemRunId: runId,
        turnItemTypes: ["run_interrupt_request", "run_interrupt_result"],
        turnItemStatuses: ["completed", "interrupted"],
      });
      const request = turnItems.find((item) => item.type === "run_interrupt_request");
      stop = {
        unresponsiveAt: request?.unresponsiveAt,
        answered: turnItems.some((item) => item.type === "run_interrupt_result"),
      };
    }
    const processEvidence = yield* processes.observe(child.id, nowMs);

    const derived = deriveDelegatedTaskActivity({
      nowMs,
      thresholdMs,
      lastProgressAtMs: Math.max(progressAtMs, floorMs),
      previousProgressAtMs: taskMs === undefined && previousMs === undefined ? undefined : floorMs,
      blocked,
      stop,
      progressSource:
        floorMs > progressAtMs
          ? previousMs === floorMs
            ? previous?.progressSource
            : task?.activity?.progressSource
          : progressSource,
      work,
      nestedProgressAtMs: nested,
      ...(processEvidence === undefined
        ? {}
        : {
            process: {
              sampledAtMs: processEvidence.atMs,
              progressAtMs: processEvidence.progressAtMs,
              command:
                processEvidence.command === undefined
                  ? undefined
                  : { reason: "command" as const, ...processEvidence.command },
            },
          }),
    });
    return {
      ...derived,
      thresholdMs,
      open: holdsWork,
      childRunId: runId,
      outputTail: derived.evidence.kind === "command_record" ? outputTail : undefined,
    } satisfies DelegatedTaskEvaluation;
  });

  const evaluate: DelegatedTaskActivity["Service"]["evaluate"] = Effect.fn(
    "DelegatedTaskActivity.evaluate",
  )(function* (thread, task) {
    return yield* read(thread, task).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("evaluating thread activity failed", {
          threadId: thread.id,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    );
  });

  return DelegatedTaskActivity.of({ evaluate });
});

export const layer = Layer.effect(DelegatedTaskActivity, make);
