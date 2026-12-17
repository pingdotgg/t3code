import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  EventId,
  type OrchestrationV2DomainEvent,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
  type PeerLinkThreadReadError,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  TeamRelayError,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { TestClock } from "effect/testing";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerHttp from "../http.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { encodeThreadHistoryCursor } from "../orchestration-v2/threadHistoryPaging.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import * as LinkThreadHttp from "./linkThreadHttp.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerThreadRelay from "./PeerThreadRelay.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", { linkThreadStream: true });
const boxThread = ThreadId.make("thread:box");
const boxItem = TurnItemId.make("item:box");
const input = { environmentId: box.environmentId, threadId: boxThread };

const boxShell = { ...liveThreadShell(boxThread, { activeRunId: null }), title: "On the box" };
const boxProjection = idleThreadProjection(boxShell);

const archivedEvent = (id: string): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type: "thread.archived",
  threadId: boxThread,
  occurredAt: DateTime.makeUnsafe(0),
  payload: boxProjection.thread,
});

const createdEvent: OrchestrationV2DomainEvent = {
  id: EventId.make("event:created"),
  type: "thread.created",
  threadId: boxThread,
  occurredAt: DateTime.makeUnsafe(0),
  payload: boxProjection.thread,
};

/**
 * B, serving one thread to its links on real ThreadManagement + SQLite: `publish` writes
 * real domain events into the store, `endStream` simulates B closing the SSE stream, and
 * `closed` completes when B's stream is torn down.
 */
const serveBox = <E = never, R = never>(options?: {
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly routes?: Layer.Layer<never, E, R>;
}) =>
  Effect.gen(function* () {
    const closed = yield* Deferred.make<void>();
    const endStream = yield* Deferred.make<void>();
    const database = yield* SqlitePersistence.layerMemory.pipe(
      Layer.provide(NodeServices.layer),
      Layer.build,
    );
    const layerDatabase = Layer.succeedContext(database);
    const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const layerStores = Layer.mergeAll(
      layerDatabase,
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
      OrchestrationEventStore.layer.pipe(Layer.provide(layerDatabase)),
    );
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      { name: "peer-thread-relay-box" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        continuationRequests: Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          { offer: () => Effect.void, take: Effect.never },
        ),
      },
    ).pipe(Layer.provide(layerPlatform));
    const coreContext = yield* ThreadManagement.layer.pipe(
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
      Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
      Layer.provideMerge(layerStores),
      Layer.provide(layerPlatform),
      Layer.build,
    );
    const eventSink = Context.get(coreContext, EventSink.EventSinkV2);
    const realThreads = Context.get(coreContext, ThreadManagement.ThreadManagementService);
    const initialEvents: Array<OrchestrationV2DomainEvent> = [
      createdEvent,
      ...(options?.turnItems ?? []).map((item, index): OrchestrationV2DomainEvent => ({
        id: EventId.make(`event:turn-item-${index}`),
        type: "turn-item.updated",
        threadId: boxThread,
        occurredAt: item.updatedAt,
        payload: item,
      })),
    ];
    const seeded = yield* eventSink.write({ events: initialEvents });
    const snapshotSequence = seeded[seeded.length - 1]!.sequence;
    const wrappedThreads = ThreadManagement.ThreadManagementService.of({
      ...realThreads,
      streamStoredEventsFrom: (afterSequence) =>
        realThreads
          .streamStoredEventsFrom(afterSequence)
          .pipe(
            Stream.interruptWhen(Deferred.await(endStream)),
            Stream.ensuring(Deferred.succeed(closed, undefined)),
          ),
    });
    const peer = yield* servePeer(
      box,
      Layer.empty,
      options?.routes === undefined
        ? LinkThreadHttp.layer
        : Layer.merge(LinkThreadHttp.layer, options.routes),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeedContext(coreContext),
          Layer.succeed(ThreadManagement.ThreadManagementService, wrappedThreads),
        ),
      ),
    );
    const publish = (event: OrchestrationV2DomainEvent) =>
      eventSink.write({ events: [event] }).pipe(Effect.map((stored) => stored[0]!));
    return { ...peer, publish, endStream, closed, snapshotSequence };
  });

/** A, holding the link and relaying B's threads to its own clients. */
const makeLaptopWith = <E = never>(
  extra: Layer.Layer<ManagedPolicy.ManagedPolicy | TeamRelay.TeamRelay, E> = Layer.empty as never,
) =>
  Effect.gen(function* () {
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const relay = yield* PeerThreadRelay.layer.pipe(
      Layer.provide(extra),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(FetchHttpClient.layer),
      Layer.build,
    );
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      relay: Context.get(relay, PeerThreadRelay.PeerThreadRelay),
    };
  });

const makeLaptop = makeLaptopWith();

const encodeStreamItem = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);

it.effect("relays a linked thread's snapshot and live items, and stops when the client does", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");

      const received = yield* Queue.unbounded<unknown>();
      const subscription = yield* a.relay.subscribe(input).pipe(
        Stream.runForEach((item) => Queue.offer(received, item)),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(received)).toMatchObject({
        kind: "snapshot",
        snapshotSequence: b.snapshotSequence,
        projection: { thread: { id: boxThread, title: "On the box" } },
      });
      const storedArchived = yield* b.publish(archivedEvent("event:archived-1"));
      expect(yield* Queue.take(received)).toMatchObject({
        kind: "event",
        sequence: storedArchived.sequence,
        event: { type: "thread.archived", threadId: boxThread },
      });

      // The client unsubscribing ends B's stream, not only A's relay of it.
      yield* Fiber.interrupt(subscription);
      yield* Deferred.await(b.closed);

      expect(
        yield* a.relay.historyPage({
          ...input,
          cursor: encodeThreadHistoryCursor({
            snapshotSequence: b.snapshotSequence,
            sourceThreadId: boxThread,
            sourceItemId: boxItem,
            position: 0,
          }),
        }),
      ).toMatchObject({
        hasMoreHistory: false,
        nextCursor: null,
        items: [],
      });
      expect(yield* a.relay.item({ ...input, itemId: boxItem })).toEqual({ item: null });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells the client when the linked environment closes the stream", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const ended = yield* a.relay
        .subscribe(input)
        .pipe(Stream.runDrain, Effect.flip, Effect.forkScoped);
      yield* Deferred.succeed(b.endStream, undefined);
      expect(yield* Fiber.join(ended)).toMatchObject({ reason: "unreachable", label: "Box" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("serves a thread only to a link's own session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const linkBearer = `Bearer ${(yield* a.links.resolve(box.environmentId)).token}`;
      const agent = yield* b.auth.issueMcpClientSession({
        label: "ChatGPT",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      const http = yield* HttpClient.HttpClient;
      const statusOf = (headers: Record<string, string>) =>
        http
          .execute(
            HttpClientRequest.get(
              `${b.url}${PEER_LINK_THREAD_STREAM_ROUTE}?thread=${encodeURIComponent(boxThread)}`,
            ).pipe(HttpClientRequest.setHeaders(headers)),
          )
          .pipe(Effect.map((response) => response.status));

      expect(yield* statusOf({})).toBe(401);
      // An outside agent's session reads through `/mcp`, never here.
      expect(yield* statusOf({ authorization: `Bearer ${agent.token}` })).toBe(403);
      // A browser page never holds a link's token, so no page's request is served.
      expect(yield* statusOf({ authorization: linkBearer, origin: "https://app.t3.codes" })).toBe(
        403,
      );
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect("tells a client why a linked environment's thread cannot be read", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const session = (yield* b.linkedSessions)[0]!.sessionId;
      const reasonOf = (target: Partial<typeof input> = {}) =>
        a.relay.subscribe({ ...input, ...target }).pipe(
          Stream.runHead,
          Effect.flip,
          Effect.map(({ reason, label }: PeerLinkThreadReadError) => ({ reason, label })),
        );

      expect(yield* reasonOf({ threadId: ThreadId.make("thread:box-gone") })).toEqual({
        reason: "thread_not_found",
        label: "Box",
      });

      yield* Ref.set(b.bearers, []);
      expect(
        yield* reasonOf({ environmentId: EnvironmentId.make("environment-elsewhere") }),
      ).toEqual({ reason: "unknown_link", label: null });
      // A box from before it served threads to links is never asked for one.
      yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box"));
      expect(yield* reasonOf()).toEqual({ reason: "incompatible", label: "Box" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* Ref.set(b.descriptor, box);

      yield* b.auth.revokeSession(session);
      expect(yield* reasonOf()).toEqual({ reason: "rejected", label: "Box" });

      yield* Ref.set(b.bearers, []);
      yield* TestClock.adjust(Duration.days(31));
      expect(yield* reasonOf()).toEqual({ reason: "expired", label: "Box" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("leaves out what a newer linked environment sends that this one cannot pass on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const frames = [
        encodeStreamItem({ kind: "snapshot", snapshotSequence: 7, projection: boxProjection }),
        // An event type added after this version, which its schema reads but never writes.
        JSON.stringify({ kind: "event", sequence: 8, event: { type: "thread.teleported" } }),
        encodeStreamItem({
          kind: "event",
          sequence: 9,
          event: archivedEvent("event:9"),
        }),
      ];
      const b = yield* servePeer(
        box,
        Layer.empty,
        HttpRouter.add(
          "GET",
          PEER_LINK_THREAD_STREAM_ROUTE,
          Effect.succeed(
            HttpServerResponse.stream(
              Stream.fromIterable(frames).pipe(
                Stream.map((frame) => `data: ${frame}\n\n`),
                Stream.concat(Stream.never),
                Stream.encodeText,
              ),
              { contentType: "text/event-stream" },
            ),
          ),
        ),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);

      const relayed = yield* a.relay.subscribe(input).pipe(Stream.take(2), Stream.runCollect);
      expect(relayed.map((item) => [item.kind, "sequence" in item ? item.sequence : null])).toEqual(
        [
          ["snapshot", null],
          ["event", 9],
        ],
      );
      // Each one goes on to this environment's client in the same encoding.
      expect(relayed.map((item) => encodeStreamItem(item))).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const decodeTurnItem = Schema.decodeUnknownEffect(OrchestrationV2TurnItem);

it.effect(
  "negotiates compact wire opt-ins and streams live events cleanly behind HTTP compression",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-10-05T00:00:00.000Z");
        const turnItem = yield* decodeTurnItem({
          id: "item:peer-compact-1",
          threadId: boxThread,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "assistant_message",
          status: "completed",
          title: null,
          messageId: "msg:peer-compact-1",
          text: "Peer link compacted payload ".repeat(32),
          streaming: false,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        });
        const seenUrls = yield* Ref.make<ReadonlyArray<string>>([]);
        const recordUrls = HttpRouter.middleware(
          (httpEffect) =>
            Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
              Ref.update(seenUrls, (urls) => [...urls, request.url]).pipe(
                Effect.andThen(httpEffect),
              ),
            ),
          { global: true },
        );
        const b = yield* serveBox({
          turnItems: [turnItem],
          routes: Layer.merge(ServerHttp.layerHttpCompression, recordUrls),
        });
        const a = yield* makeLaptop;
        yield* linkTo(a.links, b, "read-only");

        // Default subscription without client opt-ins keeps turnItems/bodies expanded while
        // still using peer-to-peer compactIds (expanded transparently by PeerThreadRelay).
        const defaultReceived = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const defaultSub = yield* a.relay.subscribe(input).pipe(
          Stream.runForEach((item) => Queue.offer(defaultReceived, item)),
          Effect.forkScoped,
        );
        const defaultFirst = yield* Queue.take(defaultReceived);
        expect(defaultFirst.kind).toBe("snapshot");
        if (defaultFirst.kind === "snapshot") {
          expect(defaultFirst.snapshotHash).toBeUndefined();
          expect(defaultFirst.turnItemsOmitLocalVisible).toBeUndefined();
          expect(defaultFirst.projection.turnItems).toHaveLength(1);
        }
        yield* Fiber.interrupt(defaultSub);

        const received = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const compact = { ...input, acceptCompactTurnItems: true, acceptDedupedBodies: true };
        const subscription = yield* a.relay.subscribe({ ...compact, ifSnapshotMatches: null }).pipe(
          Stream.runForEach((item) => Queue.offer(received, item)),
          Effect.forkScoped,
        );

        const first = yield* Queue.take(received);
        expect(first.kind).toBe("snapshot");
        if (first.kind === "snapshot") {
          expect(first.turnItemsOmitLocalVisible).toBe(true);
          expect(first.projection.turnItems).toEqual([]);
          const restored = boundedSnapshotProjection(first);
          expect(restored.turnItems).toHaveLength(1);
          expect(restored.turnItems[0]?.id).toBe(turnItem.id);
          const ifSnapshotMatches = first.snapshotHash;
          if (!ifSnapshotMatches) throw new Error("Missing linked snapshot hash");
          const next = (acceptCompactTurnItems: boolean) =>
            a.relay
              .subscribe({ ...compact, acceptCompactTurnItems, ifSnapshotMatches })
              .pipe(Stream.take(1), Stream.runCollect);
          expect(yield* next(true)).toEqual([{ kind: "synchronized" }]);
          expect((yield* Ref.get(seenUrls)).at(-1)).toContain(
            `ifSnapshotMatches=${ifSnapshotMatches}`,
          );
          // A different wire representation at the same sequence must replace the snapshot.
          expect(yield* next(false)).toMatchObject([
            { kind: "snapshot", snapshotSequence: first.snapshotSequence },
          ]);
        }

        // Live event must flush immediately through HTTP compression while the SSE stream stays open.
        const storedArchived = yield* b.publish(archivedEvent("event:compact-archived"));
        const liveItem = yield* Queue.take(received);
        expect(liveItem).toMatchObject({
          kind: "event",
          sequence: storedArchived.sequence,
          event: { type: "thread.archived", threadId: boxThread },
        });
        yield* Fiber.interrupt(subscription);

        const page = yield* a.relay.historyPage({
          ...input,
          cursor: encodeThreadHistoryCursor({
            snapshotSequence: b.snapshotSequence,
            sourceThreadId: boxThread,
            sourceItemId: turnItem.id,
            position: 0,
            inclusive: true,
          }),
        });
        expect(page.items).toHaveLength(1);
        expect(page.items[0]?.item.id).toBe(turnItem.id);

        const urls = yield* Ref.get(seenUrls);
        const streamUrls = urls.filter((url) => url.startsWith(PEER_LINK_THREAD_STREAM_ROUTE));
        const defaultStreamUrl = streamUrls[0];
        const compactStreamUrl = streamUrls[1];
        const historyUrl = urls.find((url) => url.startsWith(PEER_LINK_THREAD_HISTORY_ROUTE));
        expect(defaultStreamUrl).not.toContain("compactTurnItems=1");
        expect(defaultStreamUrl).not.toContain("dedupeBodies=1");
        expect(defaultStreamUrl).toContain("compactIds=1");
        expect(compactStreamUrl).toContain("compactTurnItems=1");
        expect(compactStreamUrl).toContain("dedupeBodies=1");
        expect(compactStreamUrl).toContain("compactIds=1");
        expect(compactStreamUrl).not.toContain("ifSnapshotMatches");
        expect(historyUrl).toContain("compactIds=1");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

type OwnershipState =
  | { readonly kind: "signed_in"; readonly personId: string }
  | { readonly kind: "signed_out" };

const makePrivateOwnershipLayer = (
  privateEnvironmentId: EnvironmentId,
  relayState: Ref.Ref<OwnershipState>,
  whoamiCalls: Ref.Ref<number>,
) =>
  Layer.merge(
    ManagedPolicy.layerTest({
      schemaVersion: 1,
      organization: "Acme",
      privateBotEnvironment: {
        environmentId: privateEnvironmentId,
        ownerPersonId: "owner-1",
      },
    }),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- TruCode: Team Relay's whoami has no real test layer.
    Layer.mock(TeamRelay.TeamRelay)({
      call: (method) => {
        if (method !== "teamrelay.whoami") {
          return Effect.fail(new TeamRelayError({ reason: "refused", detail: "unexpected" }));
        }
        return Ref.update(whoamiCalls, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(relayState)),
          Effect.flatMap((state) =>
            state.kind === "signed_out"
              ? Effect.fail(
                  new TeamRelayError({ reason: "refused", status: 403, detail: "signed out" }),
                )
              : Effect.succeed({
                  personId: state.personId,
                  email: "owner@example.com",
                  displayName: "Owner",
                  orgRole: "member",
                }),
          ),
        );
      },
    }),
  );

it.effect(
  "closes an active idle private thread subscription on sign-out or account change and delivers no later updates",
  () =>
    Effect.forEach(
      [{ kind: "signed_out" } as const, { kind: "signed_in", personId: "owner-2" } as const],
      (nextState) =>
        Effect.scoped(
          Effect.gen(function* () {
            const relayState = yield* Ref.make<OwnershipState>({
              kind: "signed_in",
              personId: "owner-1",
            });
            const whoamiCalls = yield* Ref.make(0);
            const b = yield* serveBox();
            const a = yield* makeLaptopWith(
              makePrivateOwnershipLayer(box.environmentId, relayState, whoamiCalls),
            );
            yield* linkTo(a.links, b, "read-only");

            const received = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
            const subscription = yield* a.relay.subscribe(input).pipe(
              Stream.runForEach((item) => Queue.offer(received, item)),
              Effect.flip,
              Effect.forkScoped,
            );

            expect((yield* Queue.take(received)).kind).toBe("snapshot");
            expect(yield* Ref.get(whoamiCalls)).toBe(1);

            // Live updates do not trigger per-event ownership checks.
            const stored8 = yield* b.publish(archivedEvent("event:fork-8"));
            const stored9 = yield* b.publish(archivedEvent("event:fork-9"));
            expect(yield* Queue.take(received)).toMatchObject({
              kind: "event",
              sequence: stored8.sequence,
            });
            expect(yield* Queue.take(received)).toMatchObject({
              kind: "event",
              sequence: stored9.sequence,
            });
            expect(yield* Ref.get(whoamiCalls)).toBe(1);

            // Lose ownership while the stream is completely idle.
            yield* Ref.set(relayState, nextState);
            yield* TestClock.adjust(Duration.seconds(30));

            const failure = yield* Fiber.join(subscription);
            expect(failure).toMatchObject({ reason: "rejected", label: "Box" });
            expect(failure.message).toContain("Unable to verify the owner of this private machine");
            expect(failure.message).not.toContain("owner-1");
            yield* Deferred.await(b.closed);

            // Later updates on the peer cannot reach the closed subscription.
            yield* b.publish(archivedEvent("event:fork-10"));
            expect(yield* Queue.size(received)).toBe(0);

            const callsAfterClose = yield* Ref.get(whoamiCalls);
            expect(callsAfterClose).toBe(2);
            yield* TestClock.adjust(Duration.minutes(2));
            expect(yield* Ref.get(whoamiCalls)).toBe(callsAfterClose);
          }),
        ).pipe(Effect.provide(NodeHttpServer.layerTest)),
      { discard: true },
    ),
);

it.effect(
  "keeps a private thread subscription alive while the owner stays valid and cancels checks cleanly on unsubscribe",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relayState = yield* Ref.make<OwnershipState>({
          kind: "signed_in",
          personId: "owner-1",
        });
        const whoamiCalls = yield* Ref.make(0);
        const b = yield* serveBox();
        const a = yield* makeLaptopWith(
          makePrivateOwnershipLayer(box.environmentId, relayState, whoamiCalls),
        );
        yield* linkTo(a.links, b, "read-only");

        const received = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const subscription = yield* a.relay.subscribe(input).pipe(
          Stream.runForEach((item) => Queue.offer(received, item)),
          Effect.forkScoped,
        );

        expect((yield* Queue.take(received)).kind).toBe("snapshot");
        expect(yield* Ref.get(whoamiCalls)).toBe(1);

        yield* TestClock.adjust(Duration.seconds(30));
        expect(yield* Ref.get(whoamiCalls)).toBe(2);
        yield* TestClock.adjust(Duration.seconds(30));
        expect(yield* Ref.get(whoamiCalls)).toBe(3);

        const stored11 = yield* b.publish(archivedEvent("event:fork-11"));
        expect(yield* Queue.take(received)).toMatchObject({
          kind: "event",
          sequence: stored11.sequence,
        });

        yield* Fiber.interrupt(subscription);
        yield* Deferred.await(b.closed);

        const callsAfterCancel = yield* Ref.get(whoamiCalls);
        yield* TestClock.adjust(Duration.minutes(5));
        expect(yield* Ref.get(whoamiCalls)).toBe(callsAfterCancel);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("does not run ownership checks or interrupt ordinary shared link subscriptions", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const relayState = yield* Ref.make<OwnershipState>({ kind: "signed_out" });
      const whoamiCalls = yield* Ref.make(0);
      const b = yield* serveBox();
      const a = yield* makeLaptopWith(
        makePrivateOwnershipLayer(
          EnvironmentId.make("environment-private-vm"),
          relayState,
          whoamiCalls,
        ),
      );
      yield* linkTo(a.links, b, "read-only");

      const received = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
      const subscription = yield* a.relay.subscribe(input).pipe(
        Stream.runForEach((item) => Queue.offer(received, item)),
        Effect.forkScoped,
      );

      expect((yield* Queue.take(received)).kind).toBe("snapshot");
      expect(yield* Ref.get(whoamiCalls)).toBe(0);

      yield* TestClock.adjust(Duration.seconds(30));
      yield* TestClock.adjust(Duration.seconds(30));
      expect(yield* Ref.get(whoamiCalls)).toBe(0);

      const stored12 = yield* b.publish(archivedEvent("event:fork-12"));
      expect(yield* Queue.take(received)).toMatchObject({
        kind: "event",
        sequence: stored12.sequence,
      });

      yield* Fiber.interrupt(subscription);
      yield* Deferred.await(b.closed);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("streams linked text ticks as text-delta when the client opts in", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-10-05T00:00:00.000Z");
      const later = DateTime.makeUnsafe("2026-10-05T00:00:01.000Z");
      const prefix = "Linked thread streams this sentence. ".repeat(40);
      const chunk = " and then a short tail";
      const replyEvent = (id: string, text: string, updatedAt: DateTime.Utc) =>
        decodeTurnItem({
          id: "item:peer-stream-1",
          threadId: boxThread,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "assistant_message",
          status: "running",
          title: null,
          messageId: "msg:peer-stream-1",
          text,
          streaming: true,
          startedAt: now,
          completedAt: null,
          updatedAt,
        }).pipe(
          Effect.map((payload): OrchestrationV2DomainEvent => ({
            id: EventId.make(id),
            type: "turn-item.updated",
            threadId: boxThread,
            occurredAt: updatedAt,
            payload,
          })),
        );
      const seenUrls = yield* Ref.make<ReadonlyArray<string>>([]);
      const recordUrls = HttpRouter.middleware(
        (httpEffect) =>
          Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
            Ref.update(seenUrls, (urls) => [...urls, request.url]).pipe(Effect.andThen(httpEffect)),
          ),
        { global: true },
      );
      const b = yield* serveBox({ routes: recordUrls });
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");
      const received = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
      const sub = yield* a.relay
        .subscribe({ ...input, acceptTextDeltas: true, acceptCompactItemBodies: true })
        .pipe(
          Stream.runForEach((item) => Queue.offer(received, item)),
          Effect.forkScoped,
        );
      expect((yield* Queue.take(received)).kind).toBe("snapshot");
      yield* b.publish(yield* replyEvent("event:stream-1", prefix, now));
      yield* b.publish(archivedEvent("event:flush-1"));
      yield* Queue.take(received);
      yield* Queue.take(received);
      yield* b.publish(yield* replyEvent("event:stream-2", `${prefix}${chunk}`, later));
      yield* b.publish(archivedEvent("event:flush-2"));
      const deltaTick = yield* Queue.take(received);
      yield* Fiber.interrupt(sub);

      const streamUrl = (yield* Ref.get(seenUrls)).find((url) =>
        url.startsWith(PEER_LINK_THREAD_STREAM_ROUTE),
      );
      expect(streamUrl).toContain("textDeltas=1");
      expect(streamUrl).toContain("compactItemBodies=1");
      expect(deltaTick).toMatchObject({
        kind: "text-delta",
        target: "turn-item",
        offset: prefix.length,
        chunk,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
