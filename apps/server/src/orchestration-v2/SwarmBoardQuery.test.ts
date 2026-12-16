import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as SwarmBoardQuery from "./SwarmBoardQuery.ts";
import {
  makeProviderThread,
  makeThread,
  providerThreadUpdatedEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const modelSelection = { instanceId, model: "gemini-4-hydrogen-high" };
const parentThreadId = ThreadId.make("thread-swarm-parent");
const childThreadId = ThreadId.make("thread-swarm-child");
const missingThreadId = ThreadId.make("thread-swarm-missing");
const providerRootId = ProviderThreadId.make("provider-swarm-root");
const ROOT_SESSION = "7d40e54d-5977-4239-940b-246cdd81a12b";
const WORKER_SESSION = "a357bf27-2091-4589-dd1e-c49f7a816115";

function seedEvents(now: DateTime.Utc): Array<OrchestrationV2DomainEvent> {
  return [
    threadCreatedEvent(
      "swarm-board:parent",
      makeThread(parentThreadId, now, {
        providerInstanceId: instanceId,
        modelSelection,
        activeProviderThreadId: providerRootId,
      }),
      now,
    ),
    threadCreatedEvent(
      "swarm-board:child",
      makeThread(childThreadId, now, {
        providerInstanceId: instanceId,
        modelSelection,
        createdBy: "agent",
        creationSource: "provider",
        lineage: {
          parentThreadId,
          relationshipToParent: "subagent",
          rootThreadId: parentThreadId,
        },
      }),
      now,
    ),
    threadCreatedEvent(
      "swarm-board:missing",
      makeThread(missingThreadId, now, {
        providerInstanceId: instanceId,
        modelSelection,
      }),
      now,
    ),
    providerThreadUpdatedEvent(
      "swarm-board:provider-root",
      makeProviderThread(parentThreadId, providerRootId, now, {
        driver,
        providerInstanceId: instanceId,
        nativeThreadRef: { driver, nativeId: ROOT_SESSION, strength: "strong" },
      }),
      now,
    ),
  ];
}

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "swarm-board-query-" }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
)("SwarmBoardQuery", (it) => {
  it.effect("reads roster, board posts, mention edges, overview, and child fallback", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const now = yield* DateTime.now;
      const { profile } = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);

      const swarmDir = path.join(
        profile,
        "antigravity-acp",
        "brain",
        ROOT_SESSION,
        ".system_generated",
        "swarm",
      );
      const workerLogsDir = path.join(
        profile,
        "antigravity-acp",
        "brain",
        WORKER_SESSION,
        ".system_generated",
        "logs",
      );
      yield* fs.makeDirectory(swarmDir, { recursive: true });
      yield* fs.makeDirectory(workerLogsDir, { recursive: true });

      yield* fs.writeFileString(
        path.join(swarmDir, "members.json"),
        JSON.stringify({
          title: "Native Swarm Test",
          members: {
            coordinator: {
              conversation_id: ROOT_SESSION,
              role: "coordinator",
              model: "gemini-4-hydrogen-xhigh",
              wake_mode: "mentions",
              last_read_seq: 2,
              killed: false,
            },
            researcher: {
              conversation_id: WORKER_SESSION,
              role: "worker",
              model: "gemini-4-hydrogen-high",
              wake_mode: "working",
              last_read_seq: 1,
              killed: false,
            },
          },
        }),
      );

      yield* fs.writeFileString(
        path.join(swarmDir, "board.jsonl"),
        [
          JSON.stringify({
            seq: 1,
            agent: "coordinator",
            text: "@researcher Check the API schema.",
            time: "2026-12-15 16:30:00",
          }),
          JSON.stringify({
            seq: 2,
            agent: "researcher",
            text: "@all Schema looks clean, see #1.",
            time: "2026-12-15 16:31:00",
            channel: "findings",
          }),
        ].join("\n") + "\n",
      );

      yield* fs.writeFileString(
        path.join(swarmDir, "view.json"),
        JSON.stringify({
          as_of_seq: 2,
          headline: "API schema verified",
          phase: { label: "Review", index: 1, total: 2 },
          attention: [],
          workstreams: [
            {
              id: "ws-1",
              title: "Schema audit",
              owners: ["researcher"],
              state: "done",
              note: "Completed",
            },
          ],
          milestones: [{ id: "m-1", text: "Schema verified" }],
          risks: [],
        }),
      );

      yield* fs.writeFileString(
        path.join(workerLogsDir, "transcript.jsonl"),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "read_file" }],
        }) + "\n",
      );

      const runtime = ProviderReplayHarness.layerWithRegistry(
        { name: "swarm-board-query" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      );
      const layer = Layer.mergeAll(
        runtime,
        SwarmBoardQuery.layer.pipe(
          Layer.provide(Layer.mergeAll(runtime, Layer.succeed(ServerConfig.ServerConfig, config))),
        ),
      );

      const { fromParent, fromChild, fromMissing } = yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events: seedEvents(now) });
        const query = yield* SwarmBoardQuery.SwarmBoardQuery;
        return {
          fromParent: yield* query.getSwarmBoard({ threadId: parentThreadId }),
          fromChild: yield* query.getSwarmBoard({ threadId: childThreadId }),
          fromMissing: yield* query.getSwarmBoard({ threadId: missingThreadId }),
        };
      }).pipe(Effect.provide(layer));

      expect(fromMissing.board).toBeNull();
      expect(fromParent.board).not.toBeNull();
      expect(fromChild.board?.swarmId).toBe(ROOT_SESSION);
      expect(fromParent.board?.title).toBe("Native Swarm Test");
      expect(fromParent.board?.head).toBe(2);
      expect(fromParent.board?.channels).toEqual(["main", "findings"]);
      expect(fromParent.board?.overview?.headline).toBe("API schema verified");
      expect(fromParent.board?.edges).toEqual(
        expect.arrayContaining([
          { from: "coordinator", to: "researcher", count: 1, direct: 1, viaAll: 0 },
          { from: "researcher", to: "coordinator", count: 1, direct: 0, viaAll: 1 },
        ]),
      );
      const researcher = fromParent.board?.members.find((m) => m.name === "researcher");
      expect(researcher?.status).toBe("working");
      expect(researcher?.steps).toBe(3);
      expect(researcher?.unread).toBe(1);
      expect(researcher?.activity).toBe("read_file");
    }),
  );
});
