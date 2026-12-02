import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  ANYCHAT_THREAD_TAG,
  CommandId,
  MessageId,
  type OrchestrationV2CreationSource,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, vi } from "vite-plus/test";

import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for thread commands"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "anychat-threads" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

afterEach(() => {
  vi.unstubAllEnvs();
});

const createThread = (threadId: ThreadId, anychat: boolean) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:anychat"),
      title: "Chat",
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(anychat ? { anychat: true } : {}),
      createdBy: "user",
      creationSource: "web",
    });
  });

const tagsOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    return (yield* projections.getThreadShell(threadId))?.tags ?? [];
  });

const setTag = (threadId: ThreadId, tag: string, tagged: boolean) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.dispatch({
      type: "thread.tag.set",
      commandId: CommandId.make(`tag:${threadId}:${tag}:${tagged}`),
      threadId,
      tag,
      tagged,
    });
  });

const sendMessage = (threadId: ThreadId, creationSource: OrchestrationV2CreationSource) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const id = `message:${threadId}:${creationSource}`;
    return yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId,
      messageId: MessageId.make(id),
      text: "Hello",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource,
    });
  });

const messageIdsOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"]);
    return messages.map((message) => message.id);
  });

it.layer(layerTest)("Chat thread tag", (it) => {
  it.effect("is refused, with no thread made, while no anychat server is configured", () =>
    Effect.gen(function* () {
      vi.stubEnv("T3CODE_ANYCHAT_URL", "");
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:anychat-off");
      const refused = yield* createThread(threadId, true).pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorDispatchError");
      assert.isNull(yield* projections.getThreadShell(threadId));
    }),
  );

  it.effect("is set when the thread is created as a Chat thread", () =>
    Effect.gen(function* () {
      vi.stubEnv("T3CODE_ANYCHAT_URL", "http://anychat.test");
      const chat = ThreadId.make("thread:anychat-on");
      const classic = ThreadId.make("thread:anychat-classic");
      yield* createThread(chat, true);
      yield* createThread(classic, false);
      assert.deepEqual(yield* tagsOf(chat), [ANYCHAT_THREAD_TAG]);
      assert.deepEqual(yield* tagsOf(classic), []);
    }),
  );

  it.effect("cannot be added or removed afterwards, while other tags can", () =>
    Effect.gen(function* () {
      vi.stubEnv("T3CODE_ANYCHAT_URL", "http://anychat.test");
      const chat = ThreadId.make("thread:anychat-reserved");
      const classic = ThreadId.make("thread:anychat-reserved-classic");
      yield* createThread(chat, true);
      yield* createThread(classic, false);
      const removed = yield* setTag(chat, ANYCHAT_THREAD_TAG, false).pipe(Effect.flip);
      const added = yield* setTag(classic, ANYCHAT_THREAD_TAG, true).pipe(Effect.flip);
      assert.equal(removed._tag, "OrchestratorDispatchError");
      assert.equal(added._tag, "OrchestratorDispatchError");
      yield* setTag(chat, "anychat", true);
      assert.deepEqual(yield* tagsOf(chat), [ANYCHAT_THREAD_TAG, "anychat"]);
      assert.deepEqual(yield* tagsOf(classic), []);
    }),
  );

  it.effect("is not copied to a side chat, which keeps the other tags", () =>
    Effect.gen(function* () {
      vi.stubEnv("T3CODE_ANYCHAT_URL", "http://anychat.test");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const chat = ThreadId.make("thread:anychat-source");
      const side = ThreadId.make("thread:anychat-side");
      yield* createThread(chat, true);
      yield* setTag(chat, "demo", true);
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("side-chat"),
        sourceThreadId: chat,
        targetThreadId: side,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      assert.deepEqual(yield* tagsOf(side), ["demo"]);
      assert.deepEqual(yield* tagsOf(chat), [ANYCHAT_THREAD_TAG, "demo"]);
    }),
  );

  it.effect("takes messages from the web app but refuses the mobile app", () =>
    Effect.gen(function* () {
      vi.stubEnv("T3CODE_ANYCHAT_URL", "http://anychat.test");
      const chat = ThreadId.make("thread:anychat-messages");
      const classic = ThreadId.make("thread:anychat-messages-classic");
      yield* createThread(chat, true);
      yield* createThread(classic, false);
      const refused = yield* sendMessage(chat, "mobile").pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorDispatchError");
      assert.deepEqual(yield* messageIdsOf(chat), []);
      yield* sendMessage(chat, "web");
      yield* sendMessage(classic, "mobile");
      assert.deepEqual(yield* messageIdsOf(chat), [MessageId.make(`message:${chat}:web`)]);
      assert.deepEqual(yield* messageIdsOf(classic), [MessageId.make(`message:${classic}:mobile`)]);
    }),
  );
});
