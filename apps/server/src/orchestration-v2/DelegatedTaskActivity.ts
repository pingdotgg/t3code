import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2DelegatedTaskActivity,
  type OrchestrationV2Subagent,
  type RunId,
} from "@t3tools/contracts";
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
  readonly blocked: { readonly reason: "question" | "approval"; readonly sinceMs: number } | null;
  /** Work the child is waiting on, most relevant first. */
  readonly work: ReadonlyArray<DelegatedTaskWork>;
  /** Latest progress of work nested under the child, such as a grandchild's output. */
  readonly nestedProgressAtMs: ReadonlyArray<number>;
  /** OS-level evidence from the provider's process tree. */
  readonly process?: {
    /** When the tree last used CPU. */
    readonly progressAtMs?: number | undefined;
    /** A running descendant, used only when no richer work is known. */
    readonly command?: DelegatedTaskWork | undefined;
  };
}

export interface DelegatedTaskActivityResult {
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
  if (input.blocked !== null) {
    return {
      state: "waiting",
      reason: input.blocked.reason,
      sinceMs: input.blocked.sinceMs,
      lastProgressAtMs,
    };
  }
  const primary = input.work[0] ?? input.process?.command;
  const stale = input.thresholdMs !== null && input.nowMs - lastProgressAtMs >= input.thresholdMs;
  if (stale) {
    return {
      state: "quiet",
      ...(primary === undefined ? {} : { reason: primary.reason, label: primary.label }),
      sinceMs: lastProgressAtMs,
      lastProgressAtMs,
    };
  }
  if (primary !== undefined) {
    return {
      state: "waiting",
      reason: primary.reason,
      label: primary.label,
      sinceMs: primary.sinceMs,
      lastProgressAtMs,
    };
  }
  return { state: "active", sinceMs: lastProgressAtMs, lastProgressAtMs };
}

export interface DelegatedTaskEvaluation extends DelegatedTaskActivityResult {
  readonly thresholdMs: number | null;
  /** The child still has live work, so a quiet state is worth a wake. */
  readonly open: boolean;
  readonly childRunId: RunId | null;
  readonly lastWork: string | undefined;
  readonly lastWorkStartedAtMs: number | undefined;
  readonly outputTail: string | undefined;
}

const truncate = (text: string) =>
  text.length > LABEL_CHARS ? `${text.slice(0, LABEL_CHARS - 1)}…` : text;

export class DelegatedTaskActivity extends Context.Service<
  DelegatedTaskActivity,
  {
    /**
     * `floorMs` is the progress already recorded on the parent row, so progress never moves
     * backwards after a restart empties the in-memory output clock.
     */
    readonly evaluate: (
      task: OrchestrationV2Subagent,
      floorMs?: number,
    ) => Effect.Effect<DelegatedTaskEvaluation | undefined>;
  }
>()("t3/orchestration-v2/DelegatedTaskActivity") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const outputs = yield* CommandOutputHub.CommandOutputHub;
  const settings = yield* ServerSettings.ServerSettingsService;
  const processes = yield* DelegatedTaskProcessEvidence.DelegatedTaskProcessEvidence;

  const read = Effect.fnUntraced(function* (task: OrchestrationV2Subagent, floorMs?: number) {
    if (task.childThreadId === null) return undefined;
    const child = yield* projections.getThreadShell(task.childThreadId);
    if (child === null) return undefined;
    const nowMs = yield* Effect.map(DateTime.now, DateTime.toEpochMillis);
    const preferences = yield* settings.getSettings;
    const configured = Duration.toMillis(preferences.delegatedTaskStallThreshold);
    const thresholdMs = configured > 0 ? configured : null;

    const progress: Array<number> = [
      DateTime.toEpochMillis(child.updatedAt),
      ...(floorMs === undefined ? [] : [floorMs]),
    ];
    const output = yield* outputs.latestOutput(child.id, OUTPUT_TAIL_CHARS);
    if (output !== undefined) progress.push(output.atMs);

    const work: Array<DelegatedTaskWork> = [];
    let outputTail: string | undefined;
    if (child.activeRunId !== null) {
      const { turnItems } = yield* projections.getThreadRecords(child.id, ["turnItems"], {
        turnItemRunId: child.activeRunId,
        turnItemTypes: ["command_execution"],
        turnItemStatuses: ["pending", "running", "waiting"],
      });
      for (const item of turnItems) {
        if (item.type !== "command_execution" || item.monitor === true) continue;
        if (item.status !== "running" && item.status !== "waiting" && item.status !== "pending") {
          continue;
        }
        const startedMs = DateTime.toEpochMillis(item.startedAt ?? item.updatedAt);
        const label = truncate(item.input.trim());
        work.push({ reason: "command", label, sinceMs: startedMs });
        // The hub also retains finished commands. Never attach an earlier command's
        // output to a quiet turn or to a different running command.
        if (work.length === 1 && output?.itemId === item.id && output.tail !== "") {
          outputTail = output.tail;
        }
        progress.push(DateTime.toEpochMillis(item.updatedAt));
      }
    }

    let holdsWork = child.activeRunId !== null;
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
      if (startedMs !== undefined && Number.isFinite(startedMs)) progress.push(startedMs);
      work.push({
        reason: "background_task",
        label: truncate(background.description ?? background.command ?? background.taskId),
        sinceMs: startedMs !== undefined && Number.isFinite(startedMs) ? startedMs : nowMs,
      });
    }

    const nested: Array<number> = [];
    const { subagents } = yield* projections.getThreadRecords(child.id, ["subagents"]);
    for (const grandchildTask of subagents) {
      if (
        grandchildTask.origin !== "app_owned" ||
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

    const processEvidence = yield* processes.observe(child.id, nowMs);

    const derived = deriveDelegatedTaskActivity({
      nowMs,
      thresholdMs,
      lastProgressAtMs: Math.max(...progress),
      blocked,
      work,
      nestedProgressAtMs: nested,
      ...(processEvidence === undefined
        ? {}
        : {
            process: {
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
      childRunId: child.activeRunId ?? child.latestRunId,
      lastWork: derived.reason === "command" ? derived.label : undefined,
      lastWorkStartedAtMs:
        derived.reason === "command" ? (work[0] ?? processEvidence?.command)?.sinceMs : undefined,
      outputTail,
    } satisfies DelegatedTaskEvaluation;
  });

  const evaluate: DelegatedTaskActivity["Service"]["evaluate"] = Effect.fn(
    "DelegatedTaskActivity.evaluate",
  )(function* (task, floorMs) {
    return yield* read(task, floorMs).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("evaluating delegated task activity failed", {
          taskId: task.id,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    );
  });

  return DelegatedTaskActivity.of({ evaluate });
});

export const layer = Layer.effect(DelegatedTaskActivity, make);
