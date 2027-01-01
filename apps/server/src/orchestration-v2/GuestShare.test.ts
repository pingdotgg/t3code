import { assert, it } from "@effect/vitest";
import {
  CommandId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as OrchestrationMilestones from "../milestones/OrchestrationMilestones.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerActivation } from "../serverActivation.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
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

it.effect("keeps telling of guest requests after the first read of the events fails", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    yield* orchestrator.dispatch({
      type: "thread.guest-share.redeem",
      commandId: CommandId.make("redeem"),
      threadId,
      shareId,
      guestName: "Sam",
    });
    const failed = yield* Deferred.make<void>();
    let reads = 0;
    const services = yield* Layer.build(
      OrchestrationMilestones.layer.pipe(
        Layer.provideMerge(MilestoneHub.layer),
        Layer.provide(
          Layer.succeed(Orchestrator.OrchestratorV2, {
            ...orchestrator,
            streamDomainEventsFrom: (afterSequence) =>
              Stream.suspend(() => {
                reads += 1;
                return reads > 1
                  ? orchestrator.streamDomainEventsFrom(afterSequence)
                  : Stream.fail(
                      new Orchestrator.OrchestratorDomainEventStreamError({
                        cause: "database is locked",
                      }),
                    ).pipe(Stream.ensuring(Deferred.succeed(failed, undefined)));
              }),
          }),
        ),
      ),
    );
    const requests = yield* Context.get(services, MilestoneHub.MilestoneHub).subscribe({
      types: ["thread.guest_request"],
    });
    yield* Context.get(services, OrchestrationMilestones.OrchestrationMilestones).start();
    yield* Deferred.await(failed);
    const ids = ["a", "b", "c"].map((id) => GuestMessageId.make(id));
    for (const id of ids) {
      yield* orchestrator.dispatch({
        type: "thread.guest-message.submit",
        commandId: CommandId.make(`submit:${id}`),
        threadId,
        shareId,
        guestMessageId: id,
        text: "Please check the docs",
      });
    }
    yield* TestClock.adjust("1 minute");
    const told = yield* requests.pipe(
      Stream.take(ids.length),
      Stream.runCollect,
      Effect.timeoutOption("10 seconds"),
      TestClock.withLive,
    );
    assert.deepEqual(
      Option.getOrElse(told, () => []).map((event) => event.id),
      ids.map((id) => `thread.guest_request:${id}`),
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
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
