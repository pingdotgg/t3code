import { assert, it } from "@effect/vitest";
import {
  CommandId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { GUEST_FAILURE } from "./GuestShareDecider.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for guest shares"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "guest-share" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const threadId = ThreadId.make("thread:guest-share");
const shareId = GuestShareId.make("share:one");
const guestMessageId = GuestMessageId.make("guest-message:one");

const setup = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-guest-share"),
    threadId,
    projectId: ProjectId.make("project:guest-share"),
    title: "Review me",
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "thread.guest-share.open",
    commandId: CommandId.make("open-guest-share"),
    threadId,
    shareId,
    host: "env.t3.test",
    expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 24 })),
  });
  return orchestrator;
});

const sendGuestMessage = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: string) =>
  orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(id),
    threadId,
    messageId: MessageId.make(id),
    guestMessageId,
    text: "ignored: the server sends the guest's own text",
    attachments: [],
    dispatchMode: { type: "defer_start" },
    createdBy: "user",
    creationSource: "web",
  });

it.effect("redeems a guest link once and sends each guest message once, with its turn", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const redeem = (id: string) =>
      orchestrator.dispatch({
        type: "thread.guest-share.redeem",
        commandId: CommandId.make(id),
        threadId,
        shareId,
        guestName: "Sam",
      });
    yield* redeem("redeem-1");
    assert.isTrue(Exit.isFailure(yield* Effect.exit(redeem("redeem-2"))));

    yield* orchestrator.dispatch({
      type: "thread.guest-message.submit",
      commandId: CommandId.make("submit-1"),
      threadId,
      shareId,
      guestMessageId,
      text: "Why not keep the old cache?",
    });
    assert.equal((yield* projections.getThreadShell(threadId))?.pendingGuestMessageCount, 1);

    const now = yield* DateTime.now;
    const replacement = orchestrator.dispatch({
      type: "thread.guest-share.open",
      commandId: CommandId.make("replace-pending-share"),
      threadId,
      shareId: GuestShareId.make("share:replacement"),
      host: "env.t3.test",
      expiresAt: DateTime.formatIso(DateTime.add(now, { hours: 24 })),
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(replacement)));
    assert.equal((yield* projections.getThread(threadId)).guestShare?.id, shareId);
    assert.equal((yield* projections.getThreadShell(threadId))?.pendingGuestMessageCount, 1);

    yield* sendGuestMessage(orchestrator, "send-1");
    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      projection.thread.guestShare?.messages.map((message) => message.status),
      ["sent"],
    );
    const sent = projection.messages.find((message) => message.id === MessageId.make("send-1"));
    assert.equal(sent?.text, "Why not keep the old cache?");
    assert.deepEqual(sent?.context?.guest, {
      guestMessageId,
      name: "Sam",
      text: "Why not keep the old cache?",
      shareId,
    });
    assert.lengthOf(projection.runs, 1);
    assert.equal((yield* projections.getThreadShell(threadId))?.pendingGuestMessageCount, 0);

    // A second owner device clicking Send must not start another turn.
    assert.isTrue(Exit.isFailure(yield* Effect.exit(sendGuestMessage(orchestrator, "send-2"))));
    assert.lengthOf((yield* projections.getThreadProjection(threadId)).runs, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rejects guest messages until the link is redeemed and after archive", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const submit = orchestrator.dispatch({
      type: "thread.guest-message.submit",
      commandId: CommandId.make("submit-early"),
      threadId,
      shareId,
      guestMessageId,
      text: "Hello",
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(submit)));

    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive-guest-share"),
      threadId,
    });
    assert.isNull((yield* projections.getThread(threadId)).guestShare ?? null);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("brings a settled thread back when its guest sends a request", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch({
      type: "thread.guest-share.redeem",
      commandId: CommandId.make("redeem"),
      threadId,
      shareId,
      guestName: "Sam",
    });
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle"),
      threadId,
    });
    assert.equal(
      (yield* projections.getThreadProjection(threadId)).thread.settledOverride,
      "settled",
    );
    yield* orchestrator.dispatch({
      type: "thread.guest-message.submit",
      commandId: CommandId.make("submit"),
      threadId,
      shareId,
      guestMessageId,
      text: "Why?",
    });
    const { thread } = yield* projections.getThreadProjection(threadId);
    assert.isNull(thread.settledOverride);
    assert.isNull(thread.settledAt);
  }).pipe(Effect.provide(layerTest)),
);

const openLink = (
  mode: "direct" | "full-access" | "read-only",
  id: string,
  durationMinutes?: number,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.guest-share.open",
      commandId: CommandId.make(id),
      threadId,
      shareId,
      host: "env.t3.test",
      mode,
      durationMinutes,
      expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 24 })),
    });
    yield* orchestrator.dispatch({
      type: "thread.guest-share.redeem",
      commandId: CommandId.make("accept-guest-link"),
      threadId,
      shareId,
      guestName: "Sam",
    });
  });

const submitGuest = (id: string, text = "你好", withImage = true) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.dispatch({
      type: "thread.guest-message.submit",
      commandId: CommandId.make(id),
      threadId,
      shareId,
      guestMessageId: GuestMessageId.make(id),
      text,
      attachments: withImage
        ? [
            {
              type: "image",
              id: "guestimage",
              name: "review.png",
              mimeType: "image/png",
              sizeBytes: 32,
            },
          ]
        : [],
    });
  });

const changeMode = (runtimeMode: "full-access" | "approval-required") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.runtime-mode.set",
      commandId: CommandId.make("set-" + runtimeMode),
      threadId,
      runtimeMode,
    });
  });

it.effect(
  "only a supervised, idle direct share starts one attributed turn, without an owner request",
  () =>
    Effect.gen(function* () {
      yield* setup;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      assert.propertyVal(
        yield* Effect.flip(openLink("direct", "unsupervised")),
        "cause",
        GUEST_FAILURE.supervisedRequired,
      );
      yield* changeMode("approval-required");
      yield* openLink("direct", "direct");
      yield* submitGuest("direct-one");
      yield* submitGuest("direct-one");
      assert.propertyVal(
        yield* Effect.flip(submitGuest("busy")),
        "cause",
        GUEST_FAILURE.directBusy,
      );
      const projection = yield* projections.getThreadProjection(threadId);
      assert.equal(projection.thread.guestShare?.mode, "direct");
      assert.deepEqual(
        projection.thread.guestShare?.messages.map((m) => m.status),
        ["sent"],
      );
      assert.equal((yield* projections.getThreadShell(threadId))?.pendingGuestMessageCount, 0);
      assert.lengthOf(projection.runs, 1);
      const [run] = projection.runs;
      assert.equal(run?.status, "starting");
      const sent = projection.messages.find((message) => message.id === run?.userMessageId);
      assert.equal(sent?.text, "你好");
      assert.deepEqual(sent?.context?.guest, {
        guestMessageId: GuestMessageId.make("direct-one"),
        name: "Sam",
        text: "你好",
        shareId,
      });
      assert.equal(sent?.attachments[0]?.id, "guestimage");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a guest turn after worktree setup fails until a worktree is bound", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* openLink("full-access", "worktree-link");
    const release = yield* tracker.holdWorkspace(threadId);
    yield* tracker.failWorkspace(threadId, "Worktree creation failed.");
    yield* release;

    assert.propertyVal(
      yield* Effect.flip(submitGuest("wrong-checkout")),
      "cause",
      GUEST_FAILURE.directBusy,
    );
    const blocked = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(blocked.thread.guestShare?.messages, []);
    assert.lengthOf(blocked.runs, 0);

    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("bind-guest-worktree"),
      threadId,
      worktreePath: "/repo-worktrees/guest",
    });
    yield* submitGuest("bound-worktree");
    const resumed = yield* projections.getThreadProjection(threadId);
    assert.lengthOf(resumed.runs, 1);
    assert.equal(resumed.runs[0]?.status, "starting");
  }).pipe(Effect.provide(Layer.merge(layerTest, WorktreeSetupTracker.layer))),
);

it.effect("rechecks the current grant and runtime mode at submission under the thread lock", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* changeMode("approval-required");
    yield* openLink("direct", "direct");
    yield* changeMode("full-access");
    assert.propertyVal(
      yield* Effect.flip(submitGuest("unsafe")),
      "cause",
      GUEST_FAILURE.supervisedRequired,
    );
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("end-share"),
      threadId,
    });
    assert.propertyVal(
      yield* Effect.flip(submitGuest("after-close")),
      "cause",
      GUEST_FAILURE.inactive,
    );
    const projection = yield* projections.getThreadProjection(threadId);
    assert.isNull(projection.thread.guestShare);
    assert.lengthOf(projection.runs, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a view-only link never records a request or starts a turn", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* openLink("read-only", "view");
    const error = yield* Effect.flip(submitGuest("read-only-message"));
    assert.propertyVal(error, "cause", GUEST_FAILURE.readOnly);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(projection.thread.guestShare?.messages, []);
    assert.lengthOf(projection.runs, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a new full-access grant dispatches one attributed turn without an owner request", () =>
  Effect.gen(function* () {
    yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* openLink("full-access", "full-grant", 45);
    yield* submitGuest("granted", "/compact", false);
    const projection = yield* projections.getThreadProjection(threadId);
    const share = projection.thread.guestShare;
    if (!share) return assert.fail("Missing full-access grant");
    assert.equal(share.mode, "full-access");
    assert.equal(Date.parse(share.expiresAt) - Date.parse(share.createdAt), 45 * 60_000);
    assert.equal(projection.thread.runtimeMode, "full-access");
    assert.deepEqual(
      share.messages.map((message) => message.status),
      ["sent"],
    );
    assert.lengthOf(projection.runs, 1);
    assert.equal(projection.runs[0]?.status, "starting");
    const msg = projection.messages.find((m) => m.id === projection.runs[0]?.userMessageId);
    assert.equal(msg?.context?.guest?.shareId, shareId);
    assert.equal(msg?.text, "> /compact");
    assert.equal(msg?.context?.guest?.text, "/compact");
    assert.equal((yield* projections.getThreadShell(threadId))?.pendingGuestMessageCount, 0);
    assert.propertyVal(
      yield* Effect.flip(submitGuest("busy-full")),
      "cause",
      GUEST_FAILURE.directBusy,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a full-access link cannot issue turns after a downgrade or be created on a supervised thread",
  () =>
    Effect.gen(function* () {
      yield* setup;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* openLink("full-access", "full-grant");
      yield* changeMode("approval-required");
      assert.propertyVal(
        yield* Effect.flip(submitGuest("downgraded")),
        "cause",
        GUEST_FAILURE.fullAccessRequired,
      );
      assert.propertyVal(
        yield* Effect.flip(openLink("full-access", "refused")),
        "cause",
        GUEST_FAILURE.fullAccessRequired,
      );
      const projection = yield* projections.getThreadProjection(threadId);
      assert.equal(projection.thread.runtimeMode, "approval-required");
      assert.lengthOf(projection.runs, 0);
      assert.deepEqual(projection.thread.guestShare?.messages, []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a guest can send only an attachment without adding a name to the prompt", () =>
  Effect.gen(function* () {
    yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* changeMode("approval-required");
    yield* openLink("direct", "image-link");
    yield* submitGuest("image-only", "");
    const { messages } = yield* projections.getThreadProjection(threadId);
    const sent = messages.find((message) => message.context?.guest?.shareId === shareId);
    assert.equal(sent?.text, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT);
    assert.equal(sent?.context?.guest?.name, "Sam");
    assert.equal(sent?.context?.guest?.text, "");
    assert.equal(sent?.attachments[0]?.id, "guestimage");
  }).pipe(Effect.provide(layerTest)),
);
