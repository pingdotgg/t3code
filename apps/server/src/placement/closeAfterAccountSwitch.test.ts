import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { awaitThreadClosings, threadClosings } from "../../testkit/threadClosings.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import { makePlacementBook, PlacementBookRef } from "./PlacementBook.ts";
import { placementHandoverCompactionMessageId } from "./placementMessages.ts";
import { PlacementPeers } from "./PlacementPeerCooldowns.ts";
import { makePlacementWorker } from "./PlacementWorker.ts";

// The real worker switches the account of a thread on a real orchestrator, whose agent asked to
// archive or settle it in the turn the switch cuts short.

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const first = { instanceId, model: "account-a/gpt-6.2-sol" };
const second = { instanceId, model: "account-b/gpt-6.2-sol" };
const provider: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-24T00:00:00.000Z",
  models: [first, second].map(({ model }) => ({
    slug: model,
    name: model,
    isCustom: false,
    capabilities: null,
  })),
  slashCommands: [],
  skills: [],
};
const profiles = (firstEnabled: boolean) => ({
  placementProfiles: {
    coding: {
      label: "Coding",
      entries: [
        { selection: first, enabled: firstEnabled },
        { selection: second, enabled: true },
      ],
    },
  },
});

const threadId = ThreadId.make("thread:switching");

const setup = (
  firstTurn: Effect.Effect<void> = Effect.never,
  compaction: Effect.Effect<void> = Effect.void,
) =>
  Effect.gen(function* () {
    const worktreePath = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "t3-account-switch-",
    });
    const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const release = yield* Deferred.make<void>();
    const failures = yield* PubSub.unbounded<ProviderAdapterEvent>();
    const adapter = makeCapturingCodexAdapter(turns, {
      response: "Done.",
      modelSelection: first,
      // The first turn runs until something ends it, a `/compact` ends at once unless told
      // otherwise, and the turn that goes on for the first waits for the test.
      holdTurn: Ref.get(turns).pipe(
        Effect.flatMap((seen) =>
          seen.length === 1
            ? firstTurn
            : seen.at(-1)?.text === "/compact"
              ? compaction
              : Deferred.await(release),
        ),
      ),
    });
    const layerDatabase = SqlitePersistence.layerMemory;
    const layerStores = Layer.mergeAll(
      layerDatabase,
      EventStore.layer.pipe(Layer.provideMerge(layerDatabase)),
      ProjectionStore.layer.pipe(Layer.provideMerge(layerDatabase)),
    );
    const context = yield* ThreadManagement.layer.pipe(
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(
        Layer.merge(
          ProviderReplayHarness.layerWithRegistry(
            { name: "switching" },
            ProviderAdapterRegistry.layerSingle({
              ...adapter,
              openSession: (input) =>
                adapter.openSession(input).pipe(
                  Effect.map((session) => ({
                    ...session,
                    compactThread: session.startTurn,
                    events: Stream.merge(session.events, Stream.fromPubSub(failures)),
                  })),
                ),
            }),
            { databaseLayer: layerDatabase },
          ),
          ServerSettings.layerTest(profiles(true)),
        ),
      ),
      Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
      Layer.provideMerge(layerStores),
      Layer.provideMerge(ProviderRegistryMock.layer([provider])),
      Layer.provideMerge(
        Layer.mergeAll(
          ProviderInstanceRegistry.layerEmpty,
          Layer.succeed(
            UsageLimitSources.UsageLimitSources,
            UsageLimitSources.UsageLimitSources.of({
              current: Effect.succeed([]),
              streamChanges: Stream.empty,
              refresh: Effect.void,
              consumeResetCredit: () => Effect.never,
            }),
          ),
        ),
      ),
      Layer.build,
    );
    const orchestrator = Context.get(context, Orchestrator.OrchestratorV2);
    const threads = Context.get(context, ThreadManagement.ThreadManagementService);
    const worker = yield* makePlacementWorker().pipe(
      Effect.provide(context),
      Effect.provideService(PlacementBookRef, makePlacementBook()),
      Effect.provideService(PlacementPeers, { claimWindowStart: () => Effect.succeed(true) }),
    );
    const until = (done: (projection: OrchestrationV2ThreadProjection) => boolean) =>
      orchestrator.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
        Stream.mapEffect(() => orchestrator.getThreadProjection(threadId)),
        Stream.filter(done),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
        Effect.timeout("20 seconds"),
      );

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create"),
      threadId,
      projectId: ProjectId.make("project:switching"),
      title: "Switching",
      modelSelection: first,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
    });
    yield* orchestrator.dispatch({
      type: "thread.tag.set",
      commandId: CommandId.make("command:tag"),
      threadId,
      tag: "placement:coding",
      tagged: true,
    });
    const send = (id: string, text: string, queued = false) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:${id}`),
        threadId,
        messageId: MessageId.make(`message:${id}`),
        text,
        attachments: [],
        dispatchMode: { type: queued ? "queue_after_active" : "start_immediately" },
      });
    yield* send("start", "Fix it, then close this thread.");
    const run = (yield* until((projection) =>
      projection.providerTurns.some((turn) => turn.status === "running"),
    )).runs[0]!;

    return {
      orchestrator,
      threads,
      worker,
      settings: Context.get(context, ServerSettings.ServerSettingsService),
      until,
      send,
      run,
      release: Deferred.succeed(release, undefined),
      /** The agent's own request, in the turn that runs now. */
      ask: (action: "archive" | "settle") =>
        threads.closeThread({
          action,
          threadId,
          commandId: CommandId.make(`command:ask:${action}`),
          byOwnAgent: true,
        }),
      /** Its account refuses the turn that runs now. */
      hitLimit: orchestrator.getThreadProjection(threadId).pipe(
        Effect.flatMap(({ providerTurns }) => {
          const turn = providerTurns.find((candidate) => candidate.status === "running")!;
          return PubSub.publish(failures, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: run.ordinal,
            failureItemOrdinal: 50,
            status: "failed",
            failure: { class: "usage_limit", message: "Limit.", code: null, retryable: false },
            threadDisposition: "reusable",
          });
        }),
      ),
      /** The run that goes on for the first one, once its turn runs. */
      continued: until((projection) =>
        projection.runs.some(
          (candidate) =>
            candidate.ordinal > 1 &&
            candidate.modelSelection.model === second.model &&
            candidate.status === "running",
        ),
      ),
      closings: threadClosings(orchestrator, threadId),
      /** Nothing closed it, and no request is left that could. */
      staysOpen: Effect.gen(function* () {
        expect(yield* threads.closeRequested(threadId)).toBeUndefined();
        expect(yield* threadClosings(orchestrator, threadId)).toEqual([]);
      }),
      closed: (action: "archive" | "settle") =>
        awaitThreadClosings(
          orchestrator,
          threadId,
          action === "archive" ? "thread.archived" : "thread.settled",
        ).pipe(Effect.timeout("20 seconds")),
    };
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.live.each([
  { action: "archive", cause: "turned off" },
  { action: "settle", cause: "turned off" },
  { action: "archive", cause: "out of usage" },
] as const)(
  "an agent's $action outlives a switch off an account that is $cause",
  ({ action, cause }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* setup();
        yield* thread.ask(action);
        if (cause === "turned off") {
          yield* thread.settings.updateSettings(profiles(false));
        } else {
          yield* thread.hitLimit;
          yield* thread.until((projection) => projection.runs[0]?.status === "failed");
        }
        yield* thread.worker.sweep();

        const during = yield* thread.continued;
        expect(during.runs[0]?.status).toBe(cause === "turned off" ? "interrupted" : "failed");
        expect(yield* thread.closings).toEqual([]);

        yield* thread.release;
        expect(yield* thread.closed(action)).toEqual([`thread.${action}d`]);
      }),
    ),
);

it.live.each(["closes", "stays open"] as const)(
  "a thread whose turn ended before the switch $0 after its /compact ends or is stopped",
  (outcome) =>
    Effect.scoped(
      Effect.gen(function* () {
        const ends = yield* Deferred.make<void>();
        const stopped = outcome === "stays open";
        const thread = yield* setup(Deferred.await(ends), stopped ? Effect.never : Effect.void);
        yield* thread.ask("archive");
        // As the worker queues it when the account finishes this turn but takes no next one.
        const messageId = placementHandoverCompactionMessageId(threadId, thread.run.id);
        yield* thread.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "server",
          commandId: CommandId.make(messageId),
          threadId,
          messageId,
          text: "/compact",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* Deferred.succeed(ends, undefined);
        if (stopped) {
          yield* thread.until((projection) => projection.runs[1]?.status === "running");
          yield* thread.orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("command:stop"),
            threadId,
          });
          yield* thread.until((projection) => projection.runs[1]?.status === "interrupted");
          return yield* thread.staysOpen;
        }
        expect(yield* thread.closed("archive")).toEqual(["thread.archived"]);
        const { runs } = yield* thread.orchestrator.getThreadProjection(threadId);
        expect(runs.map((run) => run.status)).toEqual(["completed", "completed"]);
      }),
    ),
);

it.live.each(["a stop", "a message", "an unsettle"] as const)(
  "$0 after the request keeps a thread that switched accounts open",
  (change) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* setup();
        yield* thread.ask("archive");
        if (change === "a stop") {
          yield* thread.threads.interruptThread({
            projectId: ProjectId.make("project:switching"),
            commandId: CommandId.make("command:stop"),
            threadId,
            runId: thread.run.id,
          });
          yield* thread.until((projection) => projection.runs[0]?.status === "interrupted");
          yield* thread.staysOpen;
          return;
        }
        // Queued before the switch, so it waits behind the turn that goes on.
        if (change === "a message") yield* thread.send("more", "One more thing.", true);
        yield* thread.settings.updateSettings(profiles(false));
        yield* thread.worker.sweep();
        yield* thread.continued;
        if (change === "an unsettle") {
          yield* thread.orchestrator.dispatch({
            type: "thread.unsettle",
            commandId: CommandId.make("command:unsettle"),
            threadId,
            reason: "user",
          });
        }
        const over = yield* thread
          .until((projection) =>
            projection.runs.every((run) => run.status !== "queued" && run.completedAt !== null),
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* thread.release;
        yield* Fiber.join(over);
        yield* thread.staysOpen;
      }),
    ),
);
