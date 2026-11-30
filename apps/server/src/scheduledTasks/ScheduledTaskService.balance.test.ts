import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { ScheduledTaskPlacement, type RunActivity } from "./ScheduledTaskPlacement.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeUpsertInput = Schema.decodeUnknownSync(ScheduledTaskUpsertInput);
const taskInput = (title: string, extra: Record<string, unknown> = {}) =>
  decodeUpsertInput({
    title,
    prompt: `Run ${title}.`,
    enabled: true,
    schedule: { type: "interval", everyMs: 3_600_000 },
    projectId: "project-balance",
    workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
    modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    ...extra,
  });

const serviceWith = (input: {
  readonly launchedHere: Ref.Ref<ReadonlyArray<string>>;
  readonly placed: Ref.Ref<ReadonlyArray<{ title: string; prompt: string; fireKey: string }>>;
  readonly elsewhere: boolean | "uncertain";
}) =>
  ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (launch) =>
            Ref.update(input.launchedHere, (titles) => [...titles, launch.title]).pipe(
              Effect.as({ threadId: ThreadId.make("thread-here") } as never),
            ),
          isNonGitProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        ManagedPolicy.layerTest(),
        Layer.succeed(ScheduledTaskPlacement, {
          launchElsewhere: ({ task, prompt, fireKey }) =>
            Ref.update(input.placed, (calls) => [
              ...calls,
              { title: task.title, prompt, fireKey },
            ]).pipe(
              Effect.andThen(
                input.elsewhere === "uncertain"
                  ? Effect.fail(
                      new ScheduledTaskError({
                        taskId: task.id,
                        message:
                          "Could not confirm the run started on box 2; it may be running there.",
                      }),
                    )
                  : Effect.succeed(
                      input.elsewhere
                        ? Option.some({
                            environmentId: EnvironmentId.make("environment-box-2"),
                            label: "box 2",
                            threadId: ThreadId.make("thread-there"),
                          })
                        : Option.none(),
                    ),
              ),
            ),
          readPlacedRun: () => Effect.succeedNone,
          settlePlacedRun: () => Effect.void,
        }),
      ),
    ),
    Layer.provide(SqlitePersistence.layerMemory),
  );

const settledRun = (service: ScheduledTaskService.ScheduledTaskService["Service"], id: string) =>
  service.subscribeList().pipe(
    Stream.map(({ tasks }) => tasks.find((task) => task.id === id)),
    Stream.filter((task) => task !== undefined && task.runCount > 0),
    Stream.runHead,
    Effect.map(Option.getOrUndefined),
  );

it.effect(
  "starts a balanced fire on the machine placement picks, and here when it picks none",
  () =>
    Effect.gen(function* () {
      for (const elsewhere of [true, false]) {
        const launchedHere = yield* Ref.make<ReadonlyArray<string>>([]);
        const placed = yield* Ref.make<
          ReadonlyArray<{ title: string; prompt: string; fireKey: string }>
        >([]);
        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const balanced = (yield* service.upsert(taskInput("balanced", { loadBalance: true })))
            .task;
          const pinned = (yield* service.upsert(taskInput("pinned"))).task;
          assert.equal(balanced.loadBalance, true);
          assert.equal(pinned.loadBalance, false);

          const settled = settledRun(service, balanced.id);
          yield* service.runNow({ id: balanced.id });
          const run = yield* settled;
          assert.equal(run?.lastRunStatus, "succeeded");
          yield* service.runNow({ id: pinned.id });

          const calls = yield* Ref.get(placed);
          assert.deepEqual(
            calls.map(({ title, prompt }) => ({ title, prompt })),
            [{ title: "balanced", prompt: "Run balanced." }],
          );
          assert.match(calls[0]?.fireKey ?? "", /^scheduled-task:.+:manual$/);
          assert.deepEqual(
            yield* Ref.get(launchedHere),
            elsewhere ? ["pinned"] : ["balanced", "pinned"],
          );
        }).pipe(Effect.provide(serviceWith({ launchedHere, placed, elsewhere })));
      }
    }),
);

it.effect("keeps load balancing only on a task that starts a new chat here each run", () =>
  Effect.gen(function* () {
    const launchedHere = yield* Ref.make<ReadonlyArray<string>>([]);
    const placed = yield* Ref.make<
      ReadonlyArray<{ title: string; prompt: string; fireKey: string }>
    >([]);
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const balanced = (yield* service.upsert(taskInput("balanced", { loadBalance: true }))).task;

      // A client that predates the choice sends none, and keeps it.
      const renamed = yield* service.upsert({ ...taskInput("renamed"), id: balanced.id });
      assert.equal(renamed.task.loadBalance, true);
      const off = yield* service.upsert({
        ...taskInput("renamed", { loadBalance: false }),
        id: balanced.id,
      });
      assert.equal(off.task.loadBalance, false);

      const refused = yield* service
        .upsert(taskInput("one chat", { loadBalance: true, threadMode: "fresh_session" }))
        .pipe(Effect.flip);
      assert.equal(
        refused.message,
        "Only a task that runs on this server and starts a new chat each run can load balance.",
      );

      // Moving a balanced task to one chat, from a client that sends no choice, drops it.
      const again = (yield* service.upsert(taskInput("again", { loadBalance: true }))).task;
      const oneChat = yield* service.upsert({
        ...taskInput("again", { threadMode: "fresh_session" }),
        id: again.id,
      });
      assert.equal(oneChat.task.loadBalance, false);
    }).pipe(Effect.provide(serviceWith({ launchedHere, placed, elsewhere: true })));
  }),
);

it.effect("fails a balanced fire that may have started elsewhere instead of starting it here", () =>
  Effect.gen(function* () {
    const launchedHere = yield* Ref.make<ReadonlyArray<string>>([]);
    const placed = yield* Ref.make<
      ReadonlyArray<{ title: string; prompt: string; fireKey: string }>
    >([]);
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const balanced = (yield* service.upsert(taskInput("balanced", { loadBalance: true }))).task;
      const settled = settledRun(service, balanced.id);
      yield* service.runNow({ id: balanced.id });
      const run = yield* settled;
      assert.equal(run?.lastRunStatus, "failed");
      assert.equal(
        run?.lastRunError,
        "Could not confirm the run started on box 2; it may be running there.",
      );
      assert.deepEqual(yield* Ref.get(launchedHere), []);
    }).pipe(Effect.provide(serviceWith({ launchedHere, placed, elsewhere: "uncertain" })));
  }),
);

it.effect("a fire waits on the previous run's chat on the machine it was placed on", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-30T09:00:00.000Z"));
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const placedThreads = yield* Ref.make<ReadonlyArray<string>>([]);
    const reads = yield* Ref.make<ReadonlyArray<{ environmentId: string; threadId: string }>>([]);
    const peerAnswer = yield* Ref.make<Option.Option<RunActivity>>(Option.none());
    const settled = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Layer.mock(Scheduler.Scheduler)({
            register: (name, work) =>
              name !== "scheduled-tasks"
                ? Effect.void
                : Effect.context<Effect.Services<typeof work>>().pipe(
                    Effect.flatMap((context) =>
                      Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                    ),
                  ),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          ManagedPolicy.layerTest(),
          Layer.succeed(ScheduledTaskPlacement, {
            launchElsewhere: () =>
              Ref.modify(placedThreads, (threads) => {
                const threadId = ThreadId.make(`thread-there-${threads.length + 1}`);
                return [threadId, [...threads, threadId]];
              }).pipe(
                Effect.map((threadId) =>
                  Option.some({
                    environmentId: EnvironmentId.make("environment-box-2"),
                    label: "box 2",
                    threadId,
                  }),
                ),
              ),
            readPlacedRun: ({ environmentId, threadId }) =>
              Ref.update(reads, (calls) => [...calls, { environmentId, threadId }]).pipe(
                Effect.andThen(Ref.get(peerAnswer)),
              ),
            settlePlacedRun: ({ threadId }) =>
              Ref.update(settled, (threads) => [...threads, threadId]),
          }),
        ),
      ),
      Layer.provide(SqlitePersistence.layerMemory),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(taskInput("balanced", { loadBalance: true }));
      // A balanced fire runs beside the poll, so wait for what it writes.
      const until = (predicate: (listed: ScheduledTask) => boolean) =>
        service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((listed) => listed.id === task.id)),
          Stream.filter((listed) => listed !== undefined && predicate(listed)),
          Stream.runHead,
          Effect.map(Option.getOrUndefined),
        );
      const pollAt = (iso: string) =>
        TestClock.setTime(Date.parse(iso)).pipe(
          Effect.andThen(Effect.flatten(Ref.get(runDueWork))),
        );

      yield* pollAt("2026-11-30T10:00:00.000Z");
      yield* until((listed) => listed.runCount === 1);

      yield* Ref.set(
        peerAnswer,
        Option.some({
          closed: false,
          running: true,
          lastActivityAtMs: Date.parse("2026-11-30T10:00:00.000Z"),
        }),
      );
      yield* pollAt("2026-11-30T11:00:00.000Z");
      const waiting = yield* until((listed) => listed.lastRunError !== null);
      assert.equal(
        waiting?.lastRunError,
        "Waiting for the previous run to finish (chat thread-there-1 on environment-box-2). Settle or archive that chat to start the next run.",
      );
      assert.deepEqual(yield* Ref.get(reads), [
        { environmentId: "environment-box-2", threadId: "thread-there-1" },
      ]);
      assert.deepEqual(yield* Ref.get(placedThreads), ["thread-there-1"]);

      // That machine stopped answering, so its run is dead and the next recheck fires.
      yield* Ref.set(peerAnswer, Option.none());
      yield* pollAt("2026-11-30T11:10:00.000Z");
      yield* until((listed) => listed.runCount === 2);
      assert.deepEqual(yield* Ref.get(placedThreads), ["thread-there-1", "thread-there-2"]);
      assert.deepEqual(yield* Ref.get(settled), []);

      // Its agent finished without settling the chat; the next fire settles it there.
      yield* Ref.set(
        peerAnswer,
        Option.some({
          closed: false,
          running: false,
          lastActivityAtMs: Date.parse("2026-11-30T11:20:00.000Z"),
        }),
      );
      yield* pollAt("2026-11-30T15:00:00.000Z");
      yield* until((listed) => listed.runCount === 3);
      assert.deepEqual(yield* Ref.get(settled), ["thread-there-2"]);
    }).pipe(Effect.provide(layer));
  }),
);
