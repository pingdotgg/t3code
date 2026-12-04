import { assert, it } from "@effect/vitest";
import {
  CommandId,
  GuestId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for guest shares"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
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

it.effect("drops guest attribution that a client sends on its own message", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-message"),
      threadId,
      messageId: MessageId.make("owner-message"),
      text: "Mine",
      context: { version: 1, records: [], guest: { guestMessageId, name: "Sam", text: "Mine" } },
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const projection = yield* projections.getThreadProjection(threadId);
    const sent = projection.messages.find(
      (message) => message.id === MessageId.make("owner-message"),
    );
    assert.isUndefined(sent?.context?.guest);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a queued guest message unchanged when the owner tries to edit it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-first"),
      threadId,
      messageId: MessageId.make("owner-first"),
      text: "Start",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "thread.guest-share.redeem",
      commandId: CommandId.make("redeem"),
      threadId,
      shareId,
      guestName: "Sam",
    });
    yield* orchestrator.dispatch({
      type: "thread.guest-message.submit",
      commandId: CommandId.make("submit"),
      threadId,
      shareId,
      guestMessageId,
      text: "Why?",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send-queued"),
      threadId,
      messageId: MessageId.make("send-queued"),
      guestMessageId,
      text: "",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    const queued = (yield* projections.getThreadProjection(threadId)).runs.find(
      (run) => run.status === "queued",
    );
    assert.isDefined(queued);

    const edit = orchestrator.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make("edit"),
      threadId,
      runId: queued.id,
      text: "My own words",
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(edit)));
    const message = (yield* projections.getThreadProjection(threadId)).messages.find(
      (candidate) => candidate.id === MessageId.make("send-queued"),
    );
    assert.equal(message?.context?.guest?.text, "Why?");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("shows a guest message as dismissed when the owner cancels its queued send", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-first"),
      threadId,
      messageId: MessageId.make("owner-first"),
      text: "Start",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "thread.guest-share.redeem",
      commandId: CommandId.make("redeem"),
      threadId,
      shareId,
      guestName: "Sam",
    });
    yield* orchestrator.dispatch({
      type: "thread.guest-message.submit",
      commandId: CommandId.make("submit"),
      threadId,
      shareId,
      guestMessageId,
      text: "Why?",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send-queued"),
      threadId,
      messageId: MessageId.make("send-queued"),
      guestMessageId,
      text: "",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    const queued = (yield* projections.getThreadProjection(threadId)).runs.find(
      (run) => run.status === "queued",
    );
    assert.isDefined(queued);
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel"),
      threadId,
      runId: queued.id,
    });
    const { thread } = yield* projections.getThreadProjection(threadId);
    assert.equal(
      thread.guestShare?.messages.find((message) => message.id === guestMessageId)?.status,
      "dismissed",
    );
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

const openShareWith = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: GuestShareId,
  options: {
    readonly maxGuests?: number;
    readonly autoSend?: boolean;
    readonly tokenBudget?: number;
  },
) =>
  Effect.gen(function* () {
    yield* orchestrator.dispatch({
      type: "thread.guest-share.open",
      commandId: CommandId.make(`open:${id}`),
      threadId,
      shareId: id,
      host: "env.t3.test",
      expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 24 })),
      ...options,
    });
  });

it.effect("lets up to maxGuests browsers join and attributes each message to its guest", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const redeem = (share: GuestShareId, guestId: string, guestName: string) =>
      Effect.exit(
        orchestrator.dispatch({
          type: "thread.guest-share.redeem",
          commandId: CommandId.make(`redeem:${share}:${guestId}`),
          threadId,
          shareId: share,
          guestName,
          guestId: GuestId.make(guestId),
        }),
      );
    // A link without maxGuests still takes one browser.
    assert.isTrue(Exit.isSuccess(yield* redeem(shareId, "ann", "Ann")));
    assert.isTrue(Exit.isFailure(yield* redeem(shareId, "bea", "Bea")));

    const pair = GuestShareId.make("share:pair");
    yield* openShareWith(orchestrator, pair, { maxGuests: 2 });
    assert.isTrue(Exit.isSuccess(yield* redeem(pair, "ann", "Ann")));
    assert.isTrue(Exit.isSuccess(yield* redeem(pair, "bea", "Bea")));
    assert.isTrue(Exit.isFailure(yield* redeem(pair, "cy", "Cy")));
    const share = (yield* projections.getThread(threadId)).guestShare;
    assert.equal(share?.guestName, "Ann");
    assert.deepEqual(
      share?.guests?.map((guest) => guest.name),
      ["Ann", "Bea"],
    );

    // A guest the share does not know cannot post.
    const stranger = orchestrator.dispatch({
      type: "thread.guest-message.submit",
      commandId: CommandId.make("submit-stranger"),
      threadId,
      shareId: pair,
      guestMessageId: GuestMessageId.make("guest-message:stranger"),
      guestId: GuestId.make("cy"),
      text: "Let me in",
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(stranger)));

    yield* orchestrator.dispatch({
      type: "thread.guest-message.submit",
      commandId: CommandId.make("submit-bea"),
      threadId,
      shareId: pair,
      guestMessageId,
      guestId: GuestId.make("bea"),
      text: "Bea here",
    });
    yield* sendGuestMessage(orchestrator, "send-bea");
    const projection = yield* projections.getThreadProjection(threadId);
    const sent = projection.messages.find((message) => message.id === MessageId.make("send-bea"));
    assert.equal(sent?.text, "Message from guest Bea, sent by the owner:\n\nBea here");
    assert.equal(sent?.context?.guest?.name, "Bea");
    assert.equal(projection.thread.guestShare?.messages[0]?.guestName, "Bea");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("tells the agent an auto-sent guest message was not reviewed by the owner", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sendAs = (share: GuestShareId, id: string, creationSource: "web" | "server") =>
      Effect.gen(function* () {
        const message = GuestMessageId.make(`guest-message:${id}`);
        yield* orchestrator.dispatch({
          type: "thread.guest-share.redeem",
          commandId: CommandId.make(`redeem:${id}`),
          threadId,
          shareId: share,
          guestName: "Sam",
          guestId: GuestId.make("sam"),
        });
        yield* orchestrator.dispatch({
          type: "thread.guest-message.submit",
          commandId: CommandId.make(`submit:${id}`),
          threadId,
          shareId: share,
          guestMessageId: message,
          guestId: GuestId.make("sam"),
          tokensUsed: 0,
          text: "Hi",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          guestMessageId: message,
          text: "",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource,
        });
        return (yield* projections.getThreadProjection(threadId)).messages.find(
          (candidate) => candidate.id === MessageId.make(id),
        )?.text;
      });

    const auto = GuestShareId.make("share:auto");
    yield* openShareWith(orchestrator, auto, { autoSend: true, tokenBudget: 1_000 });
    assert.equal(
      yield* sendAs(auto, "auto-send", "server"),
      "Message from guest Sam, sent automatically without the owner's review:\n\nHi",
    );
    // Only a link with auto-send makes a server send read as unreviewed.
    const manual = GuestShareId.make("share:manual");
    yield* openShareWith(orchestrator, manual, {});
    assert.equal(
      yield* sendAs(manual, "manual-send", "server"),
      "Message from guest Sam, sent by the owner:\n\nHi",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses auto-send without a token budget, and messages once the budget is reached", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const unlimited = openShareWith(orchestrator, GuestShareId.make("share:unlimited"), {
      autoSend: true,
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(unlimited)));

    const budgeted = GuestShareId.make("share:budgeted");
    yield* openShareWith(orchestrator, budgeted, { tokenBudget: 100 });
    yield* orchestrator.dispatch({
      type: "thread.guest-share.redeem",
      commandId: CommandId.make("redeem-budgeted"),
      threadId,
      shareId: budgeted,
      guestName: "Sam",
      guestId: GuestId.make("sam"),
    });
    const submit = (id: string, tokensUsed: number | undefined) =>
      Effect.exit(
        orchestrator.dispatch({
          type: "thread.guest-message.submit",
          commandId: CommandId.make(id),
          threadId,
          shareId: budgeted,
          guestMessageId: GuestMessageId.make(`guest-message:${id}`),
          guestId: GuestId.make("sam"),
          ...(tokensUsed === undefined ? {} : { tokensUsed }),
          text: "Hi",
        }),
      );
    // Usage read before the budget was reached passes; usage at the budget, or none, does not.
    assert.isTrue(Exit.isSuccess(yield* submit("under", 99)));
    assert.isTrue(Exit.isFailure(yield* submit("reached", 100)));
    assert.isTrue(Exit.isFailure(yield* submit("unread", undefined)));
  }).pipe(Effect.provide(layerTest)),
);
