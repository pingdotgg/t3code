import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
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
  "a restart keeps waiting for a launch in a linked environment, even one out of reach",
  () =>
    Effect.gen(function* () {
      // Its own database: the base layer's service would follow, and drop, a notice it finds.
      const database = yield* Layer.build(
        SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer), Layer.fresh),
      );
      /** The service as one server run has it, with what the linked machine answers to a wait. */
      const server = (
        answer: Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>,
      ) =>
        LaunchNotices.layer.pipe(
          Layer.provide(
            Layer.effect(
              PeerForwarding.PeerForwarding,
              Effect.map(PeerForwarding.PeerForwarding, (real) =>
                PeerForwarding.PeerForwarding.of({ ...real, waitForThread: () => answer }),
              ),
            ),
          ),
          Layer.provide(Layer.succeedContext(database)),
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
          link: null,
        });
        yield* Deferred.await(waiting);
      }).pipe(
        Effect.provide(
          server(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))),
        ),
      );

      const refused = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        yield* Deferred.await(refused);
        yield* TestClock.adjust("2 seconds");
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
