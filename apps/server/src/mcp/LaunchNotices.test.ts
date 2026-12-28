import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as LaunchNotices from "./LaunchNotices.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";

const callerId = ThreadId.make("thread:caller");
const threadId = ThreadId.make("thread:launched");
const runId = RunId.make("run:launched");

it.effect(
  "a restart delivers a linked launch's notice after failed reads and an unreachable environment",
  () =>
    Effect.gen(function* () {
      // Its own database: the base layer's service would follow, and drop, a notice it finds.
      const database = yield* Layer.build(
        SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer), Layer.fresh),
      );
      const noticesSql = Context.get(database, SqlClient.SqlClient);
      const threadsSql = yield* SqlClient.SqlClient;
      const pendingReadFailed = yield* Deferred.make<void>();
      const dispatchFailed = yield* Deferred.make<void>();
      const waitedInputs = yield* Ref.make<ReadonlyArray<OrchestratorMcpThreadWaitInput>>([]);
      /** The service as one server run has it, with what the linked machine answers to a wait. */
      const server = (
        answer: Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>,
      ) =>
        LaunchNotices.layer.pipe(
          Layer.provide(
            Layer.effect(
              PeerForwarding.PeerForwarding,
              Effect.map(PeerForwarding.PeerForwarding, (real) =>
                PeerForwarding.PeerForwarding.of({
                  ...real,
                  waitForThread: (_scope, _environmentId, input) =>
                    Ref.update(waitedInputs, (current) => [...current, input]).pipe(
                      Effect.andThen(answer),
                    ),
                }),
              ),
            ),
          ),
          // Each hidden table comes back after the first failure it causes.
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.map(ThreadManagement.ThreadManagementService, (real) =>
                ThreadManagement.ThreadManagementService.of({
                  ...real,
                  dispatch: (command) =>
                    real.dispatch(command).pipe(
                      Effect.tapError(() =>
                        threadsSql`
                          ALTER TABLE hidden_transfers
                          RENAME TO orchestration_v2_projection_context_transfers
                        `.pipe(
                          Effect.andThen(Deferred.succeed(dispatchFailed, undefined)),
                          Effect.orDie,
                        ),
                      ),
                    ),
                }),
              ),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              SqlClient.SqlClient,
              new Proxy(noticesSql, {
                apply: (target, thisArg, args) =>
                  Reflect.apply(target, thisArg, args).pipe(
                    Effect.tapError(() =>
                      noticesSql`ALTER TABLE hidden_notices RENAME TO launch_notices`.pipe(
                        Effect.andThen(Deferred.succeed(pendingReadFailed, undefined)),
                      ),
                    ),
                  ),
              }),
            ),
          ),
          Layer.fresh,
        );
      const eventSink = yield* EventSink.EventSinkV2;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:caller"),
            type: "thread.created",
            threadId: callerId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(liveThreadShell(callerId)).thread,
          },
        ],
      });

      const waiting = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        yield* (yield* LaunchNotices.LaunchNotices).watch({
          callerId,
          environmentId: EnvironmentId.make("env-linked"),
          threadId,
          projectId: ProjectId.make("project:linked"),
          runId,
          messageId: MessageId.make("message:linked-notice"),
          link: null,
        });
        yield* Deferred.await(waiting);
      }).pipe(
        Effect.provide(
          server(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))),
        ),
      );

      yield* noticesSql`ALTER TABLE launch_notices RENAME TO hidden_notices`;
      yield* threadsSql`
        ALTER TABLE orchestration_v2_projection_context_transfers RENAME TO hidden_transfers
      `;
      const refused = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        for (const failed of [pendingReadFailed, refused, dispatchFailed]) {
          yield* Deferred.await(failed);
          yield* TestClock.adjust("2 seconds");
        }
        yield* eventSink.stream({ afterSequence: 0 }).pipe(
          Stream.filter(({ event }) => event.type === "run.created" && event.threadId === callerId),
          Stream.runHead,
        );
        const { messages } =
          yield* (yield* ThreadManagement.ThreadManagementService).getThreadRecords(callerId, [
            "messages",
          ]);
        expect(messages.map(({ text }) => text)).toEqual([
          expect.stringContaining("ended: completed"),
        ]);
        expect(yield* Ref.get(waitedInputs)).toContainEqual(
          expect.objectContaining({ messageId: MessageId.make("message:linked-notice") }),
        );
      }).pipe(
        Effect.provide(
          server(
            Effect.gen(function* () {
              if (yield* Deferred.succeed(refused, undefined))
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "The linked environment did not answer.",
                });
              return { threadId, runId, status: "completed", timedOut: false } as const;
            }),
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        McpToolkitSupport.makeMcpTestBaseLayer({
          name: "launch-notices",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(
            McpToolkitSupport.makeScriptedProviderAdapter({
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5",
              cwd: process.cwd(),
              capabilities: CodexProviderCapabilities,
              turns: [],
            }),
          ),
        }),
      ),
    ),
);
