// Per-run deadline enforcement for unattended-profile runs: one fiber per
// admitted occurrence sleeps out the duration budget, then interrupts exactly
// that run if it is still going. No disarm by design: the run is looked up at
// fire time, so a finished run is a no-op, and slot expiry stays the backstop.
import { CommandId, type MessageId, type ProjectId, type ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";

/** Run statuses in which an interrupt can still change anything. */
const INTERRUPTIBLE = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** Every failure is logged and swallowed: a deadline handler must never defect the layer it was forked into. */
export const armUnattendedDeadline = Effect.fn("armUnattendedDeadline")(
  (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly durationMinutes: number;
  }): Effect.Effect<void, never, ThreadManagementService> =>
    Effect.gen(function* () {
      yield* Effect.sleep(Duration.minutes(input.durationMinutes));
      const threadManagement = yield* ThreadManagementService;
      const records = yield* threadManagement
        .getProjectThreadRecords({ projectId: input.projectId, threadId: input.threadId }, ["runs"])
        .pipe(Effect.result);
      if (records._tag === "Failure") {
        yield* Effect.logWarning(
          `Unattended deadline for thread ${input.threadId} could not read the projection; the run is not interrupted.`,
        );
        return;
      }
      const run = records.success.runs.find(
        (candidate) => (candidate.userMessageId as string) === (input.messageId as string),
      );
      if (run === undefined || !INTERRUPTIBLE.has(run.status)) return;
      const interrupt = yield* threadManagement
        .interruptThread({
          projectId: input.projectId,
          commandId: CommandId.make(
            `unattended-deadline-${input.threadId}-${input.messageId as string}`,
          ),
          threadId: input.threadId,
          runId: run.id,
          reason: `Interrupted: this unattended run exceeded the bot's ${input.durationMinutes}-minute duration limit.`,
        })
        .pipe(Effect.result);
      if (interrupt._tag === "Failure") {
        yield* Effect.logWarning(
          `Unattended deadline interrupt for thread ${input.threadId} failed; the slot expiry remains as backstop.`,
        );
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Unattended deadline handler failed", Cause.pretty(cause)),
      ),
    ),
);
