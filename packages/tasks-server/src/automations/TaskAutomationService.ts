import {
  automationTaskCreator,
  TaskId,
  type TaskAutomation,
  type TaskAutomationRunOutcome,
} from "@t3tools/tasks-contracts/v1";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  AnalyticsService,
  BackgroundNotices,
  forkParked,
} from "../../../../apps/server/src/extensionApi.ts";
import { TaskAgentService } from "../agents/TaskAgentService.ts";
import { TaskRepository, type PersistTaskInput } from "../persistence/TaskRepository.ts";

const AUTOMATIONS_PAUSED_NOTICE = "automations:evaluate-failed";

const reportNotice = (notice: Parameters<BackgroundNotices["Service"]["report"]>[0]) =>
  Effect.serviceOption(BackgroundNotices).pipe(
    Effect.flatMap((notices) =>
      Option.isSome(notices) ? notices.value.report(notice) : Effect.void,
    ),
  );

const resolveNotice = (id: string) =>
  Effect.serviceOption(BackgroundNotices).pipe(
    Effect.flatMap((notices) => (Option.isSome(notices) ? notices.value.resolve(id) : Effect.void)),
  );

/** A short reason from a failure cause, only when it is already readable. */
function readableReason(cause: Cause.Cause<unknown>): string | undefined {
  const error = Cause.squash(cause);
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const line =
    message
      .split("\n")[0]
      ?.trim()
      .replace(/[.\s]+$/u, "") ?? "";
  if (line.length === 0 || line.length > 160) return undefined;
  if (/[{}[\]<>`]|\b[A-Za-z]+Error\b|\b\w+_\w+\b|\/\w+\//u.test(line)) return undefined;
  return line.charAt(0).toLowerCase() + line.slice(1);
}
import {
  AUTOMATION_FAILURE_LIMIT,
  decideAutomationSlot,
  describeSchedule,
} from "./automationSchedule.ts";

/**
 * Polling beats a long timer here: the host is a desktop machine that sleeps,
 * and a fiber parked for eight hours wakes up with a stale deadline.
 */
const AUTOMATION_TICK_INTERVAL = Duration.seconds(30);

export interface TaskAutomationServiceShape {
  /** Runs one scheduler pass. Exposed so tests can drive it deterministically. */
  readonly tick: Effect.Effect<void>;
  readonly recover: Effect.Effect<void>;
}

export class TaskAutomationService extends Context.Service<
  TaskAutomationService,
  TaskAutomationServiceShape
>()("@t3tools/tasks-server/automations/TaskAutomationService") {}

const make = Effect.gen(function* () {
  const repository = yield* TaskRepository;
  const agents = yield* TaskAgentService;
  const crypto = yield* SecureRandom.SecureRandom;
  const analytics = yield* Effect.serviceOption(AnalyticsService);

  const now = Effect.map(DateTime.now, DateTime.formatIso);
  const recordFired = (
    outcome: "started" | "skipped" | "failed",
    reason: "task_created" | "open_task" | "catch_up_missed" | "create_failed" | "invalid_schedule",
    parked = false,
  ) =>
    Option.isSome(analytics)
      ? analytics.value.record("schedule.fired", {
          kind: "automation",
          trigger: "schedule",
          outcome,
          reason,
          ...(outcome === "failed" ? { parked } : {}),
        })
      : Effect.void;
  const randomId = (prefix: string) =>
    crypto.uuidV4().pipe(Effect.map((uuid) => `${prefix}-${uuid}`));

  interface FireResult {
    readonly at: string;
    readonly slot: string;
    readonly taskId: TaskId;
  }

  /**
   * Writes back only the columns a scheduler pass owns, and only while the
   * automation is still enabled. A person who pauses, edits, or deletes an
   * automation mid-pass wins; the pass notices it lost the row and moves on.
   */
  const persistSchedule = Effect.fn("TaskAutomationService.persistSchedule")(function* (
    automation: TaskAutomation,
    patch: {
      readonly nextRunAt: string | null;
      readonly fired?: FireResult;
      readonly lastError?: string | null;
      readonly failureCount?: number;
    },
  ) {
    const applied = yield* repository.updateAutomationSchedule({
      id: automation.id,
      nextRunAt: patch.nextRunAt,
      firedAt: patch.fired?.at ?? null,
      firedSlot: patch.fired?.slot ?? null,
      firedTaskId: patch.fired?.taskId ?? null,
      lastError: patch.lastError ?? null,
      failureCount: patch.failureCount ?? 0,
      updatedAt: yield* now,
    });
    if (!applied) {
      yield* Effect.logInfo("Skipped a stale task automation write", {
        automationId: automation.id,
      });
    }
  });

  const park = (automation: TaskAutomation, lastError: string, failureCount: number) =>
    now.pipe(
      Effect.flatMap((updatedAt) =>
        repository.parkAutomation({
          id: automation.id,
          status: "disabled",
          lastError,
          failureCount,
          updatedAt,
        }),
      ),
      Effect.asVoid,
    );

  const recordOutcome = (
    automation: TaskAutomation,
    slot: string,
    outcome: TaskAutomationRunOutcome,
    taskId: TaskId | null,
    detail: string | null,
  ) =>
    repository.completeAutomationRun({
      automationId: automation.id,
      slot,
      taskId,
      outcome,
      detail,
    });

  /**
   * Matches on task metadata rather than `lastTaskId`: a crash between creating
   * the task and recording it would leave that pointer unset, and the next slot
   * would then create a duplicate instead of suppressing itself.
   */
  const hasOpenTask = (automation: TaskAutomation) =>
    repository
      .countOpenAutomationTasks({ id: automation.id })
      .pipe(Effect.map((count) => count > 0));

  const createTaskForSlot = Effect.fn("TaskAutomationService.createTaskForSlot")(function* (
    automation: TaskAutomation,
    slot: string,
  ) {
    const timestamp = yield* now;
    const task: PersistTaskInput = {
      id: TaskId.make(yield* randomId("task")),
      projectId: automation.projectId,
      title: automation.template.title,
      description: automation.template.description,
      output: null,
      status: automation.template.status,
      priority: automation.template.priority,
      createdBy: automationTaskCreator(automation.id),
      assigneeAgentRunId: null,
      sourceThreadId: null,
      sourceRunId: null,
      metadata: {
        source: "automation",
        automationId: automation.id,
        automationName: automation.name,
        slot,
      },
      tags: automation.template.tags,
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
    };
    return yield* repository.upsert(task);
  });

  const fire = Effect.fn("TaskAutomationService.fire")(
    function* (automation: TaskAutomation, slot: string, nextRunAt: string) {
      const claimedAt = yield* now;
      // The tick's list can be stale. A pause must commit either before this
      // check or after task creation, never between them.
      const result = yield* repository.withChangeTransaction(
        Effect.gen(function* () {
          const current = yield* repository.getAutomationById({ id: automation.id });
          if (
            Option.isNone(current) ||
            current.value.status !== "enabled" ||
            current.value.nextRunAt !== automation.nextRunAt ||
            current.value.updatedAt !== automation.updatedAt
          )
            return "stale" as const;

          const claimed = yield* repository.claimAutomationSlot({
            automationId: automation.id,
            slot,
            taskId: null,
            outcome: "failed",
            detail: "Interrupted before the task was recorded.",
            createdAt: claimedAt,
          });
          if (!claimed) return "claimed" as const;
          if (automation.skipIfOpen && (yield* hasOpenTask(automation))) return "open" as const;
          // Keep the claim on a failed insert so the failure can be recorded.
          return yield* Effect.result(createTaskForSlot(automation, slot));
        }),
      );
      if (result === "stale") return;
      if (result === "claimed") {
        yield* persistSchedule(automation, { nextRunAt });
        return;
      }
      if (result === "open") {
        yield* recordOutcome(
          automation,
          slot,
          "skipped-open",
          null,
          `Skipped: the last task from ${automation.name} is still open. Archive it, or turn off "Skip if a task is open".`,
        );
        yield* recordFired("skipped", "open_task");
        yield* persistSchedule(automation, { nextRunAt });
        return;
      }

      const task = yield* Effect.fromResult(result);
      yield* agents.scheduleTaskChanged({ task, reason: "created" });
      yield* recordOutcome(automation, slot, "created", task.id, null);
      yield* recordFired("started", "task_created");
      yield* persistSchedule(automation, {
        nextRunAt,
        fired: { at: claimedAt, slot, taskId: task.id },
      });
    },
    (effect, automation, slot, nextRunAt) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const failureCount = automation.failureCount + 1;
            const message = `${automation.name} couldn't create its task${
              readableReason(cause) === undefined ? "" : `: ${readableReason(cause)}`
            }. It tries again at its next run.`;
            yield* recordOutcome(automation, slot, "failed", null, message).pipe(Effect.ignore);
            yield* recordFired("failed", "create_failed", failureCount >= AUTOMATION_FAILURE_LIMIT);
            // Always advance the schedule, otherwise a permanently broken
            // automation would retry every tick for as long as the server runs.
            if (failureCount >= AUTOMATION_FAILURE_LIMIT) {
              const parked = `${automation.name} was turned off after ${failureCount} failed runs${
                readableReason(cause) === undefined ? "" : `: ${readableReason(cause)}`
              }. Fix it, then turn it back on.`;
              yield* park(automation, parked, failureCount).pipe(Effect.ignore);
              yield* reportNotice({
                id: `automation:${automation.id}:parked`,
                area: "automations",
                severity: "error",
                title: "Automation turned off",
                message: parked,
                detail: Cause.pretty(cause),
              });
            } else {
              yield* persistSchedule(automation, {
                nextRunAt,
                lastError: message,
                failureCount,
              }).pipe(Effect.ignore);
            }
            yield* Effect.logError("Task automation failed to fire", {
              automationId: automation.id,
              slot,
              cause,
            });
          }),
        ),
      ),
  );

  const evaluate = Effect.fn("TaskAutomationService.evaluate")(
    function* (automation: TaskAutomation) {
      const instant = new Date(yield* now);
      const decision = decideAutomationSlot(automation, instant);
      switch (decision.kind) {
        case "invalid": {
          // A schedule that no longer parses cannot be re-armed, so park it
          // rather than logging the same failure on every tick.
          yield* park(automation, decision.message, automation.failureCount + 1);
          yield* reportNotice({
            id: `automation:${automation.id}:invalid-schedule`,
            area: "automations",
            severity: "error",
            title: "Automation turned off",
            message: `${automation.name} was turned off: ${decision.message}`,
          });
          yield* recordFired("failed", "invalid_schedule", true);
          yield* Effect.logWarning("Disabled a task automation with an invalid schedule", {
            automationId: automation.id,
            schedule: describeSchedule(automation.schedule),
          });
          return;
        }
        case "not-due": {
          if (automation.nextRunAt !== decision.nextRunAt) {
            yield* persistSchedule(automation, { nextRunAt: decision.nextRunAt });
          }
          return;
        }
        case "skip-catch-up": {
          const claimed = yield* repository.claimAutomationSlot({
            automationId: automation.id,
            slot: decision.slot,
            taskId: null,
            outcome: "skipped-catch-up",
            detail: `Skipped the ${decision.slot} run because the computer was asleep or Cue was closed.`,
            createdAt: instant.toISOString(),
          });
          yield* persistSchedule(automation, { nextRunAt: decision.nextRunAt });
          if (!claimed) return;
          yield* recordFired("skipped", "catch_up_missed");
          yield* Effect.logInfo("Skipped a missed task automation slot", {
            automationId: automation.id,
            slot: decision.slot,
          });
          return;
        }
        case "fire": {
          yield* fire(automation, decision.slot, decision.nextRunAt);
          return;
        }
      }
    },
    (effect, automation) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Failed to evaluate a task automation", {
            automationId: automation.id,
            cause,
          }),
        ),
      ),
  );

  const tick = Effect.gen(function* () {
    const automations = yield* repository.listAutomationsByStatus({ status: "enabled" });
    yield* Effect.forEach(automations, evaluate, { discard: true, concurrency: 1 });
    yield* resolveNotice(AUTOMATIONS_PAUSED_NOTICE);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logError("Task automation tick failed", { cause }).pipe(
        Effect.andThen(
          reportNotice({
            id: AUTOMATIONS_PAUSED_NOTICE,
            area: "automations",
            severity: "warning",
            title: "Automations paused",
            message: "Automations couldn't run. They try again in 30 seconds.",
            detail: Cause.pretty(cause),
          }),
        ),
      ),
    ),
  );

  /**
   * Re-arms every enabled automation on startup. Slots missed while the process
   * was down are resolved by each automation's catch-up policy on the first
   * tick, not replayed one by one.
   */
  const recover = Effect.gen(function* () {
    const automations = yield* repository.listAutomationsByStatus({ status: "enabled" });
    yield* Effect.forEach(
      automations.filter((automation) => automation.nextRunAt === null),
      (automation) => evaluate(automation),
      { discard: true, concurrency: 1 },
    );
  }).pipe(
    Effect.catchCause((cause) => Effect.logError("Task automation recovery failed", { cause })),
  );

  yield* forkParked(
    recover.pipe(
      Effect.andThen(Effect.forever(Effect.andThen(Effect.sleep(AUTOMATION_TICK_INTERVAL), tick))),
    ),
  );

  return { tick, recover } satisfies TaskAutomationServiceShape;
});

export const TaskAutomationServiceLive = Layer.effect(TaskAutomationService, make);
