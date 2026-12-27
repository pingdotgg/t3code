// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { assert, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  makeThread,
  makeMessage,
  makeRun,
  threadCreatedEvent,
  messageUpdatedEvent,
  runEvent,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
} from "../../testkit/PersistenceFixtures.ts";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ThreadLaunchInput } from "../orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as Swarms from "./SwarmService.ts";

it.effect(
  "recovers a dispatched probe without launching it twice and persists the pause until resume",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("parent");
      const launches: ThreadLaunchInput[] = [];
      yield* store.apply(
        threadCreatedEvent("create", makeThread(threadId, now, { branch: "main" })),
      );
      const layer = Swarms.layer.pipe(
        Layer.provide(
          ProviderRegistryMock.layer([
            {
              instanceId: TEST_PROVIDER_INSTANCE_ID,
              driver: TEST_PROVIDER_DRIVER,
              enabled: true,
              installed: true,
              status: "ready",
              version: "1",
              auth: { status: "authenticated" },
              checkedAt: DateTime.formatIso(now),
              models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
              skills: [],
              slashCommands: [],
            },
          ]),
        ),
        Layer.provide(
          makeScheduledTaskServiceLayer({
            sql,
            decorateLaunch: (real) => ({
              ...real,
              isNonGitProject: () => Effect.succeed(false),
              launch: (input) =>
                Effect.sync(() => {
                  launches.push(input);
                  return makeStubLaunchResult(input.threadId!, input);
                }),
            }),
          }),
        ),
      );
      const target = { instanceId: TEST_PROVIDER_INSTANCE_ID, model: "default" };
      const id = yield* Effect.gen(function* () {
        const service = yield* Swarms.SwarmService;
        const proposal = yield* service.propose({
          threadId,
          plan: {
            title: "Tests",
            tasks: [
              { title: "Main", target, prompt: "Main task" },
              { title: "Probe", target, prompt: "Probe task", probe: true },
            ],
          },
        });
        yield* TestClock.adjust("2 seconds");
        assert.lengthOf(launches, 0);
        const approval = Option.getOrThrow(yield* Stream.runHead(service.subscribe({ threadId })));
        assert.equal(approval?.tasks[1]?.prompt, "Probe task");
        yield* service.control({ action: "start", id: proposal.id });
        yield* TestClock.adjust("2 seconds");
        assert.lengthOf(launches, 1);
        assert.deepInclude(launches[0], {
          title: "Probe",
          workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: false },
        });
        return proposal.id;
      }).pipe(Effect.provide(layer));
      const worker = launches[0]!.threadId!;
      const runId = RunId.make("probe");
      const messageId = MessageId.make(worker);
      yield* store.apply(threadCreatedEvent("worker", makeThread(worker, now)));
      yield* store.apply(
        runEvent(
          "failed",
          "run.created",
          makeRun(worker, runId, now, { userMessageId: messageId, status: "failed" }),
        ),
      );
      yield* store.apply(
        messageUpdatedEvent("prompt", makeMessage(worker, messageId, now, { runId, role: "user" })),
      );
      yield* Effect.gen(function* () {
        const service = yield* Swarms.SwarmService;
        yield* TestClock.adjust("2 seconds");
        assert.equal((yield* service.get({ id })).status, "paused");
        const paused = Option.getOrThrow(yield* Stream.runHead(service.subscribe({ threadId })));
        assert.equal(paused?.tasks[1]?.state, "failed");
        assert.isUndefined(paused?.tasks[1]?.prompt);
        assert.lengthOf(launches, 1);
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        const service = yield* Swarms.SwarmService;
        assert.equal((yield* service.list())[0]?.status, "paused");
        yield* service.control({ action: "resume", id });
        yield* TestClock.adjust("2 seconds");
        assert.deepEqual(
          launches.map((input) => input.title),
          ["Probe", "Main"],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    ),
);
