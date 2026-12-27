// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  SWARM_MAX_CONCURRENT_WORKERS,
  Swarm,
  SwarmError,
  SwarmSummary,
  type SwarmControl,
  type SwarmPropose,
  type SwarmTask,
  type SwarmView,
} from "@t3tools/contracts/swarm";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  active,
  connected,
  nextTask,
  proposePlan,
  reconcile,
  transition,
  usageBlocked,
} from "./planner.ts";

export class SwarmService extends Context.Service<
  SwarmService,
  {
    readonly propose: (input: typeof SwarmPropose.Type) => Effect.Effect<Swarm, SwarmError>;
    readonly control: (input: SwarmControl) => Effect.Effect<Swarm, SwarmError>;
    readonly list: () => Effect.Effect<readonly (typeof SwarmSummary.Type)[], SwarmError>;
    readonly get: (input: { id: string }) => Effect.Effect<Swarm, SwarmError>;
    readonly subscribe: (input: {
      threadId: ThreadId;
    }) => Stream.Stream<SwarmView | null, SwarmError>;
  }
>()("t3/swarm/SwarmService") {}

const failure = (message: string) => new SwarmError({ message });
const storageError = () => failure("Could not access the swarm record.");
const isFailure = Schema.is(SwarmError);
const encode = Schema.encodeEffect(Schema.fromJsonString(Swarm));
const summaries = Schema.decodeUnknownEffect(Schema.Array(SwarmSummary));
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Swarm));
const reportSchema = {
  type: "object",
  properties: { passed: { type: "boolean" }, summary: { type: "string", maxLength: 4000 } },
  required: ["passed", "summary"],
  additionalProperties: false,
};
const Report = Schema.Struct({ passed: Schema.Boolean, summary: Schema.String });
const isReport = Schema.is(Report);
const replaceTask = (swarm: Swarm, task: SwarmTask, next: SwarmTask): Swarm => ({
  ...swarm,
  tasks: swarm.tasks.map((item) => (item === task ? next : item)),
});
const running = (swarm: Swarm) =>
  swarm.status === "running" || swarm.status === "cancelling" || swarm.tasks.some(active);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const lock = (yield* Semaphore.make(1)).withPermits(1);
  const changes = yield* PubSub.unbounded<ThreadId>();
  const live = new Map<string, Swarm>();
  const rows = yield* sql<{
    snapshot: string;
  }>`SELECT snapshot FROM swarms WHERE status IN ('running','paused','cancelling')`;
  for (const row of rows) {
    const swarm = yield* decode(row.snapshot);
    if (running(swarm)) live.set(swarm.id, swarm);
  }
  const save = Effect.fn("SwarmService.save")(function* (swarm: Swarm) {
    const snapshot = yield* encode(swarm).pipe(Effect.mapError(storageError));
    yield* sql`
      INSERT INTO swarms (id,thread_id,status,snapshot)
      VALUES (${swarm.id},${swarm.threadId},${swarm.status},${snapshot})
      ON CONFLICT(id) DO UPDATE SET status=excluded.status,snapshot=excluded.snapshot
    `.pipe(Effect.mapError(storageError));
    if (running(swarm)) live.set(swarm.id, swarm);
    else live.delete(swarm.id);
    yield* PubSub.publish(changes, swarm.threadId);
    return swarm;
  }, Effect.uninterruptible);
  const latest = Effect.fn("SwarmService.latest")(function* (threadId: ThreadId) {
    const [row] = yield* sql<{
      snapshot: string;
    }>`SELECT snapshot FROM swarms WHERE thread_id=${threadId} ORDER BY rowid DESC LIMIT 1`;
    return row ? yield* decode(row.snapshot) : null;
  }, Effect.mapError(storageError));
  const get = Effect.fn("SwarmService.get")(function* ({ id }: { id: string }) {
    const [row] = yield* sql<{ snapshot: string }>`SELECT snapshot FROM swarms WHERE id=${id}`.pipe(
      Effect.mapError(storageError),
    );
    return row
      ? yield* decode(row.snapshot).pipe(Effect.mapError(storageError))
      : yield* failure("Unknown swarm.");
  });
  const list = Effect.fn("SwarmService.list")(function* () {
    const items =
      yield* sql`SELECT id,thread_id AS threadId,status,json_extract(snapshot,'$.title') AS title FROM swarms ORDER BY rowid DESC`;
    return yield* summaries(items);
  }, Effect.mapError(storageError));
  // Only the approval card needs full instructions. Finished reports stay available in the worker threads.
  const view = (swarm: Swarm | null): SwarmView | null =>
    !swarm || swarm.status === "proposed"
      ? swarm
      : {
          ...swarm,
          tasks: swarm.tasks.map(({ prompt: _, ...task }) =>
            task.detail && task.detail.length > 500
              ? { ...task, detail: task.detail.slice(0, 500) + "…" }
              : task,
          ),
        };
  const subscribe = ({ threadId }: { threadId: ThreadId }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const events = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(latest(threadId)),
          Stream.fromSubscription(events).pipe(
            Stream.filter((id) => id === threadId),
            Stream.debounce("50 millis"),
            Stream.mapEffect(() => latest(threadId)),
          ),
        ).pipe(Stream.map(view));
      }),
    );
  const propose = Effect.fn("SwarmService.propose")(function* ({
    threadId,
    plan,
  }: typeof SwarmPropose.Type) {
    const parent = yield* projections.findThread(threadId).pipe(Effect.mapError(storageError));
    if (
      !parent ||
      parent.archivedAt ||
      parent.deletedAt ||
      parent.linkOrigin ||
      parent.delegatedFrom
    )
      return yield* failure("Choose an active local project thread.");
    if (yield* launches.isNonGitProject(parent.projectId))
      return yield* failure("Swarm workers require a Git project.");
    const previous = yield* latest(threadId);
    if (previous && ["running", "paused", "cancelling"].includes(previous.status))
      return yield* failure("This thread already has an active swarm.");
    const swarm = proposePlan(yield* randomUuidV4, threadId, plan, yield* registry.getProviders);
    if (isFailure(swarm)) return yield* swarm;
    if (previous?.status === "proposed") yield* save({ ...previous, status: "cancelled" });
    return yield* save(swarm);
  }, lock);
  const control = Effect.fn("SwarmService.control")(function* (input: SwarmControl) {
    const current = yield* get(input);
    const next = transition(current, input.action);
    if (isFailure(next)) return yield* next;
    return yield* save(next);
  }, lock);

  const launch = Effect.fn("SwarmService.launch")(function* (
    swarm: Swarm,
    task: SwarmTask,
    threadId: ThreadId,
  ) {
    const parent = yield* projections.getThread(swarm.threadId);
    const verify = task.verifierThreadId !== undefined;
    const worker =
      verify && task.workerThreadId ? yield* projections.getThread(task.workerThreadId) : null;
    if (verify && !worker?.worktreePath)
      return yield* failure("Worker checkout unavailable for verification.");
    const target = verify && swarm.verifier ? swarm.verifier : task.target;
    const provider = (yield* registry.getProviders).find(
      (item) => item.instanceId === target.instanceId,
    );
    const mode = provider?.supportedRuntimeModes;
    yield* launches.launch({
      projectId: parent.projectId,
      commandId: CommandId.make(threadId),
      threadId,
      title: verify ? `Verify · ${task.title}` : task.title,
      modelSelection: target,
      runtimeMode:
        verify || (mode && !mode.includes(parent.runtimeMode))
          ? "approval-required"
          : parent.runtimeMode,
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "server",
      workspaceStrategy: worker?.worktreePath
        ? { type: "existing_worktree", worktreePath: worker.worktreePath }
        : { type: "worktree", baseRef: parent.branch ?? "HEAD", startFromOrigin: false },
      initialMessage: {
        messageId: MessageId.make(threadId),
        attachments: [],
        outputSchema: reportSchema,
        text: [
          verify
            ? "Independently verify the completed task in this checkout, including uncommitted changes. Inspect and test only. Do not edit files."
            : "Complete this independent task in your isolated checkout. Test your changes.",
          "Do not delegate, schedule work, push or merge. Report passed only if the task is complete and correct.",
          task.prompt,
        ].join("\n\n"),
      },
    });
  });

  const observe = Effect.fn("SwarmService.observe")(function* (swarm: Swarm, task: SwarmTask) {
    const threadId = task.verifierThreadId ?? task.workerThreadId;
    if (!threadId) return task;
    const cancelling = swarm.status === "cancelling";
    const child = yield* projections.findThread(threadId);
    if (!child || child.deletedAt) {
      if (cancelling) return { ...task, state: "cancelled" as const };
      if (child || task.state !== "starting")
        return { ...task, state: "failed" as const, detail: "Worker thread deleted." };
      if (swarm.status !== "running") return task;
      // A restart between reservation and dispatch replays the original command and message IDs.
      return yield* launch(swarm, task, threadId).pipe(
        Effect.as({
          ...task,
          state: task.verifierThreadId ? ("verifying" as const) : ("working" as const),
        }),
        Effect.catch((error) =>
          Effect.succeed({ ...task, state: "failed" as const, detail: error.message }),
        ),
      );
    }
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runForMessageId: MessageId.make(threadId),
    });
    const run = runs[0];
    if (!run)
      return {
        ...task,
        state: cancelling ? ("cancelled" as const) : ("failed" as const),
        detail: "No worker run found.",
      };
    if (!["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(run.status)) {
      if (cancelling)
        yield* threads
          .interruptThread({
            threadId,
            projectId: child.projectId,
            commandId: CommandId.make(`stop-${threadId}`),
            runId: run.id,
            followRestart: run.status !== "queued",
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Swarm worker interruption will retry", error),
            ),
          );
      return task.state === "starting"
        ? { ...task, state: task.verifierThreadId ? ("verifying" as const) : ("working" as const) }
        : task;
    }
    if (cancelling) return { ...task, state: "cancelled" as const };
    const report = run.output?.value;
    if (run.status !== "completed" || !isReport(report) || !report.passed) {
      return {
        ...task,
        state: "failed" as const,
        detail: isReport(report)
          ? report.summary
          : run.status === "completed"
            ? "No result submitted."
            : run.status,
      };
    }
    return {
      ...task,
      state:
        swarm.verifier && !task.verifierThreadId
          ? ("awaitingVerification" as const)
          : ("completed" as const),
      detail: report.summary,
    };
  });

  const tick = Effect.fn("SwarmService.tick")(function* (original: Swarm) {
    if (live.get(original.id) !== original) return;
    let swarm = original;
    const parent = yield* projections.findThread(swarm.threadId);
    if (!parent || parent.archivedAt || parent.deletedAt) {
      const cancelled = transition(swarm, "cancel");
      if (!isFailure(cancelled)) swarm = cancelled;
    }
    for (const task of swarm.tasks.filter(active)) {
      const next = yield* observe(swarm, task);
      if (next !== task) swarm = replaceTask(swarm, task, next);
    }
    swarm = reconcile(swarm);
    if (swarm !== original) yield* save(swarm);
    if (swarm.status !== "running") return;
    const providers = yield* registry.getProviders;
    const now = yield* Clock.currentTimeMillis;
    const accounts = new Set(swarm.tasks.map((task) => task.target.instanceId));
    if (swarm.verifier) accounts.add(swarm.verifier.instanceId);
    const unmetered = swarm.unmetered.filter(
      (id) =>
        !providers.find((provider) => provider.instanceId === id)?.usageLimits?.windows.length,
    );
    const held = [...accounts].filter((id) => {
      const provider = providers.find((p) => p.instanceId === id);
      return (
        !provider ||
        !connected(provider) ||
        usageBlocked(provider.usageLimits, swarm.usageStopPercent, now, unmetered.includes(id))
      );
    });
    if (
      unmetered.length !== swarm.unmetered.length ||
      held.length !== swarm.held.length ||
      held.some((id) => !swarm.held.includes(id))
    )
      swarm = yield* save({ ...swarm, held, unmetered });
    let capacity = SWARM_MAX_CONCURRENT_WORKERS;
    for (const other of live.values()) capacity -= other.tasks.filter(active).length;
    for (let slot = 0; slot < capacity; slot++) {
      const task = nextTask(swarm);
      if (!task) break;
      const threadId = ThreadId.make(yield* randomUuidV4);
      const reserved: SwarmTask =
        task.state === "awaitingVerification"
          ? { ...task, state: "starting", verifierThreadId: threadId }
          : { ...task, state: "starting", workerThreadId: threadId };
      swarm = yield* save(replaceTask(swarm, task, reserved));
      const result = yield* observe(swarm, reserved);
      if (result !== reserved) {
        swarm = yield* save(reconcile(replaceTask(swarm, reserved, result)));
      }
    }
  }, lock);
  const scope = yield* Effect.scope;
  let refreshAt = 0;
  yield* Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (live.size && now >= refreshAt) {
      refreshAt = now + 300_000;
      yield* registry.refreshUsageLimits().pipe(Effect.forkIn(scope));
    }
    for (const swarm of live.values()) {
      yield* tick(swarm).pipe(
        Effect.catchCause((cause) => Effect.logError("Swarm update failed", cause)),
      );
    }
    yield* Effect.sleep("2 seconds");
  }).pipe(Effect.forever, Effect.forkScoped);
  return SwarmService.of({ propose, control, get, list, subscribe });
});
export const layer = Layer.effect(SwarmService, make);
