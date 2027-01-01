import { assert, it } from "@effect/vitest";
import {
  CommandId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  ThreadId,
  EventId,
  NodeId,
  ProviderSessionId,
  type RunId,
  RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as OrchestrationMilestones from "../milestones/OrchestrationMilestones.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerActivation } from "../serverActivation.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { GUEST_FAILURE } from "./GuestShareDecider.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type { GuestAction } from "@t3tools/contracts/orchestrationV2";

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

const setupWith = Effect.fn(function* (permission: "approval" | "full") {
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
    permission,
    expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 24 })),
  });
  return orchestrator;
});
const setup = setupWith("approval");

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
    assert.equal(
      sent?.text,
      "Message from guest Sam, sent by the owner:\n\nWhy not keep the old cache?",
    );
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

it.effect("reports a guest request sent after restart without announcing it again", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    yield* orchestrator.dispatch({
      type: "thread.guest-share.redeem",
      commandId: CommandId.make("redeem"),
      threadId,
      shareId,
      guestName: "Sam",
    });
    const submit = (id: GuestMessageId) =>
      orchestrator.dispatch({
        type: "thread.guest-message.submit",
        commandId: CommandId.make(`submit:${id}`),
        threadId,
        shareId,
        guestMessageId: id,
        text: "Please check the docs",
      });
    yield* submit(guestMessageId);
    yield* TestClock.adjust("1 second");

    // A fresh subscriber sees only the stored thread and events from now on.
    const services = yield* Layer.build(
      OrchestrationMilestones.layer.pipe(Layer.provideMerge(MilestoneHub.layer)),
    );
    const hub = Context.get(services, MilestoneHub.MilestoneHub);
    const requests = yield* hub.subscribe({ types: ["thread.guest_request"] });
    const activation = yield* Deferred.make<void>();
    yield* Context.get(services, OrchestrationMilestones.OrchestrationMilestones)
      .start()
      .pipe(Effect.provideService(ServerActivation, Deferred.await(activation)));
    // Answered before the listener runs, as by an owner who reconnects during startup.
    yield* sendGuestMessage(orchestrator, "send-after-restart");
    yield* Deferred.succeed(activation, undefined);
    const next = GuestMessageId.make("guest-message:next");
    yield* submit(next);
    // Seeing the next request means the preceding send has been processed.
    yield* Stream.runHead(requests);
    const { events } = yield* hub.recent();
    assert.deepEqual(
      events.map((event) => event.id),
      [`thread.guest_request_resolved:${guestMessageId}`, `thread.guest_request:${next}`],
    );
    assert.deepInclude(events[0], { resolution: "sent", shareId, threadId });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lists a shared thread, used or not, until its link expires or is closed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const { listGuestShares } = yield* ProjectionStore.ProjectionStoreV2;
    const inADay = Effect.map(DateTime.now, (now) =>
      DateTime.formatIso(DateTime.add(now, { hours: 24 })),
    );
    const listed = { threadId, shareId, title: "Review me", expiresAt: yield* inADay };
    assert.deepEqual(yield* listGuestShares(), [{ ...listed, guestName: null }]);
    yield* TestClock.adjust("24 hours");
    assert.deepEqual(yield* listGuestShares(), []);

    const reopened = GuestShareId.make("share:two");
    const expiresAt = yield* inADay;
    yield* orchestrator.dispatch({
      type: "thread.guest-share.open",
      commandId: CommandId.make("reopen"),
      threadId,
      shareId: reopened,
      host: "env.t3.test",
      expiresAt,
    });
    yield* orchestrator.dispatch({
      type: "thread.guest-share.redeem",
      commandId: CommandId.make("redeem-reopened"),
      threadId,
      shareId: reopened,
      guestName: "Sam",
    });
    yield* TestClock.adjust("23 hours");
    assert.deepEqual(yield* listGuestShares(), [
      { ...listed, shareId: reopened, guestName: "Sam", expiresAt },
    ]);
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-replaced"),
      threadId,
      shareId,
    });
    assert.lengthOf(yield* listGuestShares(), 1);
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close"),
      threadId,
      shareId: reopened,
    });
    assert.deepEqual(yield* listGuestShares(), []);

    const permanent = GuestShareId.make("share:permanent");
    yield* orchestrator.dispatch({
      type: "thread.guest-share.open",
      commandId: CommandId.make("open-permanent"),
      threadId,
      shareId: permanent,
      host: "env.t3.test",
      expiresAt: null,
    });
    yield* TestClock.adjust("365 days");
    assert.deepEqual(yield* listGuestShares(), [
      { threadId, shareId: permanent, title: "Review me", guestName: null },
    ]);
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

const redeem = {
  type: "thread.guest-share.redeem",
  commandId: CommandId.make("join-share"),
  threadId,
  shareId,
  guestName: "Sam",
} as const;

it.effect("checks the current full share under the thread lock for both sends and actions", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const send = (id: string) =>
      orchestrator.dispatch({
        type: "thread.guest-message.send-direct",
        commandId: CommandId.make(id),
        threadId,
        shareId,
        guestMessageId,
        messageId: MessageId.make(id),
        text: "Hello",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
    const act = (id: string) =>
      orchestrator.dispatch({
        type: "thread.guest-share.act",
        commandId: CommandId.make(id),
        threadId,
        shareId,
        action: { type: "thread.interaction_mode.set", interactionMode: "plan" },
      });
    yield* orchestrator.dispatch(redeem);
    for (const dispatch of [send, act]) {
      assert.propertyVal(
        yield* Effect.flip(dispatch("approval")),
        "cause",
        GUEST_FAILURE.forbidden,
      );
    }
    yield* orchestrator.dispatch({
      type: "thread.guest-share.open",
      commandId: CommandId.make("open-full"),
      threadId,
      shareId,
      permission: "full",
      host: "env.t3.test",
      expiresAt: null,
    });
    assert.propertyVal(yield* Effect.flip(send("before-join")), "cause", GUEST_FAILURE.inactive);
    yield* orchestrator.dispatch({ ...redeem, commandId: CommandId.make("join-full") });
    assert.propertyVal(
      yield* Effect.flip(
        orchestrator.dispatch({
          type: "thread.guest-message.submit",
          commandId: CommandId.make("wrong-route"),
          threadId,
          shareId,
          guestMessageId,
          text: "Hello",
        }),
      ),
      "cause",
      GUEST_FAILURE.forbidden,
    );
    yield* send("first");
    const result = yield* send("queued");
    assert.isFalse(
      result.storedEvents.some(({ event }) => event.type === "thread.guest-share-updated"),
    );
    const queued = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
      (run) => run.status === "queued",
    );
    assert.isDefined(queued);
    assert.equal((yield* projections.getThreadShell(threadId))?.pendingGuestMessageCount, 0);
    const ownerEdit = yield* Effect.flip(
      orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("owner-edit"),
        threadId,
        runId: queued.id,
        text: "changed",
      }),
    );
    assert.propertyVal(
      ownerEdit,
      "cause",
      "A guest's message cannot be edited. Cancel it instead.",
    );
    const edit = (id: string, share: GuestShareId, runId: RunId) =>
      orchestrator.dispatch({
        type: "thread.guest-share.act",
        commandId: CommandId.make(id),
        threadId,
        shareId: share,
        action: { type: "queued_run.edit", runId, text: "updated" },
      });
    yield* edit("own-edit", shareId, queued.id);
    const ownerMessageId = MessageId.make("owner");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-queue"),
      threadId,
      messageId: ownerMessageId,
      text: "Owner message",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    const ownerRun = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
      (run) => run.userMessageId === ownerMessageId && run.status === "queued",
    );
    assert.isDefined(ownerRun);
    assert.propertyVal(
      yield* Effect.flip(edit("edit-owner", shareId, ownerRun.id)),
      "cause",
      GUEST_FAILURE.forbidden,
    );
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-full"),
      threadId,
    });
    assert.propertyVal(yield* Effect.flip(send("first")), "cause", GUEST_FAILURE.inactive);
    assert.propertyVal(
      yield* Effect.flip(edit("own-edit", shareId, queued.id)),
      "cause",
      GUEST_FAILURE.inactive,
    );
    for (const dispatch of [send, act]) {
      assert.propertyVal(
        yield* Effect.flip(dispatch("after-close")),
        "cause",
        GUEST_FAILURE.inactive,
      );
    }
    const replacement = GuestShareId.make("next-guest");
    yield* orchestrator.dispatch({
      type: "thread.guest-share.open",
      commandId: CommandId.make("replace"),
      threadId,
      shareId: replacement,
      permission: "full",
      host: "env.t3.test",
      expiresAt: null,
    });
    yield* orchestrator.dispatch({
      ...redeem,
      shareId: replacement,
      commandId: CommandId.make("join-replacement"),
    });
    const refused = yield* Effect.flip(edit("other-edit", replacement, queued.id));
    assert.propertyVal(refused, "cause", GUEST_FAILURE.forbidden);
    const { thread, messages } = yield* projections.getThreadRecords(threadId, ["messages"]);
    assert.equal(thread.interactionMode, "default");
    assert.equal(messages.find((message) => message.id === ownerMessageId)?.text, "Owner message");
    const edited = messages.find((message) => message.id === queued.userMessageId);
    assert.equal(edited?.text, "updated");
    assert.deepInclude(edited?.context?.guest, { text: "updated", shareId });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("routes full guest approvals and questions to the shared thread's pending requests", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setupWith("full");
    yield* orchestrator.dispatch(redeem);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const providerSessionId = ProviderSessionId.make("session:guest");
    yield* projections.apply({
      id: EventId.make("attach:guest"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: providerSessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: "gpt-5.1-codex",
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const approval = RuntimeRequestId.make("approval");
    const question = RuntimeRequestId.make("question");
    const dismiss = RuntimeRequestId.make("dismiss");
    for (const requestId of [approval, question, dismiss]) {
      yield* projections.apply({
        id: EventId.make(`request:${requestId}`),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId: NodeId.make(`node:${requestId}`),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: requestId === approval ? "command" : "user_input",
          status: "pending",
          responseCapability:
            requestId === dismiss ? { type: "message" } : { type: "live", providerSessionId },
          createdAt: now,
          resolvedAt: null,
        },
      });
    }
    const act = (action: GuestAction) =>
      orchestrator.dispatch({
        type: "thread.guest-share.act",
        commandId: CommandId.make(action.type),
        threadId,
        shareId,
        action,
      });
    yield* act({ type: "approval.respond", requestId: approval, decision: "accept" });
    yield* act({ type: "user_input.respond", requestId: question, answers: { color: "blue" } });
    yield* act({ type: "user_input.dismiss", requestId: dismiss });
    assert.equal((yield* projections.getRuntimeRequest(threadId, approval))?.decision, "accept");
    assert.deepEqual((yield* projections.getRuntimeRequest(threadId, question))?.answers, {
      color: "blue",
    });
    assert.equal((yield* projections.getRuntimeRequest(threadId, dismiss))?.decision, "cancel");
  }).pipe(Effect.provide(layerTest)),
);
