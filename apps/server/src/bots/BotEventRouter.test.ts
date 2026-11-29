import { assert, describe, it } from "@effect/vitest";
import {
  BotId,
  EventId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type BotRecord,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { runMncodeMigrations } from "../persistence/MncodeMigrations.ts";
import * as BotEventRouter from "./BotEventRouter.ts";
import * as BotHandoffService from "./BotHandoffService.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import * as BotStore from "./BotStore.ts";

const makeTestLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const base = Layer.mergeAll(BotStore.layer, BotMemoryService.layer).pipe(
    Layer.provideMerge(sqlite),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );
  const handoffs = BotHandoffService.layer.pipe(Layer.provideMerge(base));
  return BotEventRouter.layer.pipe(Layer.provideMerge(handoffs));
};

describe("BotEventRouter idempotency, silence contract & coalesced handoffs", () => {
  it.effect(
    "replays events idempotently, suppresses silent runs, and coalesces multi-hop handoffs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* runMncodeMigrations();
          const store = yield* BotStore.BotStore;
          const memory = yield* BotMemoryService.BotMemoryService;
          const handoffs = yield* BotHandoffService.BotHandoffService;
          const router = yield* BotEventRouter.BotEventRouter;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-router-" });
          const nowIso = "2026-11-29T00:00:00.000Z";
          const hash = yield* memory.hashContent("# Bot");

          const makeBot = (id: string, handle: string): BotRecord => ({
            id: BotId.make(id),
            name: handle,
            handle,
            rolePrompt: "# Bot",
            identityHash: hash,
            avatar: { kind: "monogram", value: "B", color: "blue" },
            preferredModelSelection: null,
            defaultRuntimeMode: null,
            assignedProjectIds: [],
            skillNames: [],
            connectedAppIds: [],
            browserProfileId: null,
            mainThreadId: null,
            memoryRoot: path.join(tmpDir, id),
            createdAt: nowIso,
            updatedAt: nowIso,
            archivedAt: null,
          });

          const botA = makeBot("bot-a", "alpha");
          const botB = makeBot("bot-b", "beta");
          const botC = makeBot("bot-c", "gamma");
          yield* store.upsertBot(botA);
          yield* store.upsertBot(botB);
          yield* store.upsertBot(botC);

          const routineThread = ThreadId.make("t-routine");
          const handoffThread1 = ThreadId.make("t-handoff-1");
          const handoffThread2 = ThreadId.make("t-handoff-2");
          yield* store.linkThread({
            threadId: routineThread,
            botId: botA.id,
            kind: "routine",
            parentThreadId: null,
            createdAt: nowIso,
          });
          yield* store.linkThread({
            threadId: handoffThread1,
            botId: botB.id,
            kind: "handoff",
            parentThreadId: null,
            createdAt: nowIso,
          });
          yield* store.linkThread({
            threadId: handoffThread2,
            botId: botC.id,
            kind: "handoff",
            parentThreadId: handoffThread1,
            createdAt: nowIso,
          });

          const approvalEvent: OrchestrationV2DomainEvent = {
            id: EventId.make("ev-1"),
            threadId: routineThread,
            occurredAt: DateTime.makeUnsafe(nowIso),
            type: "runtime-request.updated",
            payload: {
              id: RuntimeRequestId.make("req-1"),
              nodeId: NodeId.make("node-1"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: DateTime.makeUnsafe(nowIso),
              resolvedAt: null,
            },
          };

          const first = yield* router.handleEvent(approvalEvent, 10);
          assert.isTrue(first.handled);
          const replay = yield* router.handleEvent(approvalEvent, 10);
          assert.isFalse(replay.handled);
          yield* router.handleEvent(approvalEvent);
          assert.equal((yield* store.listInboxItems({ botId: botA.id })).length, 1);

          yield* router.markRunSilent({ threadId: routineThread, runId: RunId.make("run-silent") });
          const silentRunEvent = {
            id: EventId.make("ev-2"),
            threadId: routineThread,
            occurredAt: DateTime.makeUnsafe(nowIso),
            type: "run.updated" as const,
            payload: {
              id: RunId.make("run-silent"),
              threadId: routineThread,
              ordinal: 1,
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
              providerThreadId: null,
              userMessageId: MessageId.make("m-1"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed" as const,
              requestedAt: DateTime.makeUnsafe(nowIso),
              startedAt: DateTime.makeUnsafe(nowIso),
              completedAt: DateTime.makeUnsafe(nowIso),
              checkpointId: null,
              contextHandoffId: null,
            },
          } satisfies Extract<OrchestrationV2DomainEvent, { readonly type: "run.updated" }>;
          const silentRes = yield* router.handleEvent(silentRunEvent, 11);
          assert.isTrue(silentRes.suppressedSilent);
          assert.equal((yield* store.listInboxItems({ botId: botA.id })).length, 1);

          const h1 = yield* handoffs.create({
            fromBotId: botA.id,
            toBotIdOrHandle: "beta",
            sourceThreadId: routineThread,
            prompt: "Step 1",
          });
          yield* handoffs.start({ handoffId: h1.id, targetThreadId: handoffThread1 });

          const h2 = yield* handoffs.create({
            fromBotId: botB.id,
            toBotIdOrHandle: "gamma",
            sourceThreadId: handoffThread1,
            prompt: "Step 2",
            parentHandoffId: h1.id,
          });
          yield* handoffs.start({ handoffId: h2.id, targetThreadId: handoffThread2 });

          const h1Done = yield* router.handleEvent(
            {
              ...silentRunEvent,
              id: EventId.make("ev-3"),
              threadId: handoffThread1,
              payload: {
                ...silentRunEvent.payload,
                id: RunId.make("run-h1"),
                threadId: handoffThread1,
              },
            },
            12,
          );
          assert.equal(h1Done.handoffRootSettled, false);
          assert.equal((yield* store.listInboxItems({ botId: botB.id })).length, 0);

          const h2Done = yield* router.handleEvent(
            {
              ...silentRunEvent,
              id: EventId.make("ev-4"),
              threadId: handoffThread2,
              payload: {
                ...silentRunEvent.payload,
                id: RunId.make("run-h2"),
                threadId: handoffThread2,
              },
            },
            13,
          );
          assert.equal(h2Done.handoffRootSettled, true);
          assert.equal((yield* store.listInboxItems({ botId: botC.id })).length, 1);
          assert.equal(yield* store.getRouterCursor(BotEventRouter.BOT_ROUTER_CURSOR_KEY), 13);

          // B-05: Unlinked non-bot thread messages are ignored (not cached).
          const unlinkedThread = ThreadId.make("t-unlinked-human");
          const unlinkedRes = yield* router.handleEvent(
            {
              id: EventId.make("ev-5"),
              threadId: unlinkedThread,
              occurredAt: DateTime.makeUnsafe(nowIso),
              type: "message.updated",
              payload: {
                id: MessageId.make("m-unlinked"),
                threadId: unlinkedThread,
                runId: null,
                nodeId: null,
                createdBy: "agent",
                creationSource: "server",
                role: "assistant",
                text: "Private sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef",
                attachments: [],
                streaming: false,
                createdAt: DateTime.makeUnsafe(nowIso),
                updatedAt: DateTime.makeUnsafe(nowIso),
              },
            },
            14,
          );
          assert.isFalse(unlinkedRes.handled);

          // B-05: Bot inbox summaries redact secrets before persisting to SQLite.
          const secretThread = ThreadId.make("t-secret-bot");
          yield* store.linkThread({
            threadId: secretThread,
            botId: botA.id,
            kind: "managed",
            parentThreadId: null,
            createdAt: nowIso,
          });
          yield* router.handleEvent(
            {
              id: EventId.make("ev-6"),
              threadId: secretThread,
              occurredAt: DateTime.makeUnsafe(nowIso),
              type: "message.updated",
              payload: {
                id: MessageId.make("m-secret"),
                threadId: secretThread,
                runId: null,
                nodeId: null,
                createdBy: "agent",
                creationSource: "server",
                role: "assistant",
                text: "Done using sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef and OPENAI_API_KEY=sk-proj-secretvalue1234567890",
                attachments: [],
                streaming: false,
                createdAt: DateTime.makeUnsafe(nowIso),
                updatedAt: DateTime.makeUnsafe(nowIso),
              },
            },
            15,
          );
          yield* router.handleEvent(
            {
              ...silentRunEvent,
              id: EventId.make("ev-7"),
              threadId: secretThread,
              payload: {
                ...silentRunEvent.payload,
                id: RunId.make("run-secret"),
                threadId: secretThread,
              },
            },
            16,
          );
          const secretItems = yield* store.listInboxItems({ botId: botA.id });
          const runItem = secretItems.find((item) => item.runId === RunId.make("run-secret"));
          assert.isDefined(runItem);
          assert.isNotNull(runItem?.summary);
          assert.notInclude(runItem!.summary!, "sk-ant-api03-1234567890");
          assert.notInclude(runItem!.summary!, "sk-proj-secretvalue1234567890");
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );
});
