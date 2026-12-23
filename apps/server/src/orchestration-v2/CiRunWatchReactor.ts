import {
  CommandId,
  MessageId,
  type OrchestrationV2Notification,
  type ThreadCiRun,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";

import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { forkParked } from "../serverActivation.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { providerFailureReason } from "./PullRequestWatchReactor.ts";

const POLL_INTERVAL = "30 seconds";
const READ_FAILURE_LIMIT = 8;

interface WatchTarget {
  readonly thread: ProjectionStore.ProjectionThreadCiRuns;
  readonly run: ThreadCiRun;
}

const targetKey = ({ thread, run }: WatchTarget) =>
  `${thread.id} ${run.host}/${run.repository}/${run.runId} ${run.watch.startedAt}`;

const outcomeOf = (conclusion: string | null): OrchestrationV2Notification["outcome"] =>
  conclusion === "success"
    ? "completed"
    : conclusion === "cancelled" || conclusion === "skipped"
      ? "cancelled"
      : conclusion === "neutral" || conclusion === null
        ? "unknown"
        : "failed";

export class CiRunWatchReactor extends Context.Service<
  CiRunWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Reads every watched run once and wakes the threads whose run ended. */
    readonly sweep: () => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/CiRunWatchReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const random = yield* SecureRandom.SecureRandom;
  const readFailures = new Map<string, number>();

  const end = Effect.fn("CiRunWatchReactor.end")(function* (
    { thread, run }: WatchTarget,
    wake?: {
      readonly text: string;
      readonly outcome: OrchestrationV2Notification["outcome"];
      readonly summary: string;
    },
  ) {
    const uuid = yield* random.uuidV4();
    yield* engine.dispatch({
      type: "thread.ci-run-watch.end",
      commandId: CommandId.make(`server:ci-run-watch:${thread.id}:${uuid}`),
      threadId: thread.id,
      host: run.host,
      repository: run.repository,
      runId: run.runId,
      startedAt: run.watch.startedAt,
      ...(wake === undefined
        ? {}
        : {
            wake: {
              messageId: MessageId.make(`message:ci-run-watch:${uuid}`),
              text: wake.text,
              notification: {
                source: { kind: "monitor" as const },
                outcome: wake.outcome,
                summary: wake.summary,
              },
            },
          }),
    });
  });

  const check = Effect.fn("CiRunWatchReactor.check")(function* (target: WatchTarget) {
    const { thread, run } = target;
    // A failed move must keep the watch, but it cannot wake the thread while it leaves.
    if (thread.handoff?.state === "departing") return;
    if (thread.handoff?.state === "departed") return yield* end(target);
    const key = targetKey(target);
    const read = yield* Effect.exit(
      pullRequests.ciRun({
        projectId: thread.projectId,
        host: run.host,
        repository: run.repository,
        runId: run.runId,
      }),
    );
    if (Exit.isFailure(read)) {
      if (Cause.hasInterruptsOnly(read.cause)) return yield* Effect.interrupt;
      const reason = providerFailureReason(read.cause);
      if (reason === "rate-limited") return;
      // Network and host failures can outlast the limit; keep the watch for recovery.
      if (reason === "failed") return yield* Effect.failCause(read.cause);
      const failures = (readFailures.get(key) ?? 0) + 1;
      readFailures.set(key, failures);
      if (failures < READ_FAILURE_LIMIT) return yield* Effect.failCause(read.cause);
      return yield* end(target, {
        text: `T3 Code stopped watching CI run "${run.title}" (${run.url}) because it failed to read it ${READ_FAILURE_LIMIT} times in a row. Check it yourself, and call watch_ci_run only if it is still running.`,
        outcome: "failed",
        summary: `${run.title}: stopped watching, could not read it`,
      });
    }
    readFailures.delete(key);
    const { status, conclusion } = read.value;
    if (status !== "completed") return;
    const result = conclusion ?? "no conclusion";
    yield* end(target, {
      text: `CI run "${run.title}" finished: ${result} (${run.url}). The watch has ended. Continue the work that waited for it.`,
      outcome: outcomeOf(conclusion),
      summary: `${run.title}: ${result}`,
    });
  });

  const sweep = Effect.fn("CiRunWatchReactor.sweep")(
    function* () {
      const threads = yield* projections.getThreadsWithCiRuns();
      const targets = threads.flatMap((thread) =>
        (thread.ciRuns ?? []).map((run): WatchTarget => ({ thread, run })),
      );
      const watched = new Set(targets.map(targetKey));
      for (const key of readFailures.keys()) if (!watched.has(key)) readFailures.delete(key);
      yield* Effect.forEach(
        targets,
        (target) =>
          check(target).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("CI run watch check failed", {
                    threadId: target.thread.id,
                    run: target.run.url,
                    cause,
                  }),
            ),
          ),
        { concurrency: 4, discard: true },
      );
    },
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("CI run watch sweep failed", { cause }),
    ),
    Effect.provideService(VcsProcess.Background, true),
  );

  const start = Effect.fn("CiRunWatchReactor.start")(function* () {
    yield* forkParked(sweep().pipe(Effect.repeat(Schedule.spaced(POLL_INTERVAL)), Effect.asVoid));
  });

  return CiRunWatchReactor.of({ start, sweep });
});

export const layer = Layer.effect(CiRunWatchReactor, make);
