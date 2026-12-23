import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  EnvironmentId,
  EventId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
  type PeerLinkThreadReadError,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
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

import * as ServerHttp from "../http.ts";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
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

const archived = (sequence: number): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: archivedEvent(`event:${sequence}`),
});

/**
 * B, serving one thread to its links: `live` feeds the thread's live events, and `closed`
 * completes when B's stream of them is torn down.
 */
const serveBoxWith = <E, R>(extraRoutes: Layer.Layer<never, E, R>) =>
  Effect.gen(function* () {
    const live = yield* Queue.unbounded<OrchestrationV2StoredEvent, Cause.Done>();
    const closed = yield* Deferred.make<void>();
    let nextSequence = 8;
    const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) => Effect.succeed(threadId === boxThread ? boxShell : null),
      ensureLegacyTranscript: () => Effect.void,
      getThreadSnapshotWindow: () =>
        Effect.succeed({ snapshotSequence: 7, projection: boxProjection } as never),
      streamStoredEventsFrom: () =>
        Stream.fromQueue(live).pipe(Stream.ensuring(Deferred.succeed(closed, undefined))),
      getThreadHistoryPage: (_threadId, cursor) =>
        Effect.succeed({
          snapshotSequence: 7,
          items: [],
          hasMoreHistory: false,
          nextCursor: cursor,
        }),
      getTurnItem: () => Effect.succeed({ item: null }),
    });
    const peer = yield* servePeer(
      box,
      Layer.empty,
      Layer.merge(LinkThreadHttp.layer, extraRoutes),
    ).pipe(
      Effect.provide(
        Layer.merge(
          threads,
          Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
            eventLogId: "test-log",
            holdsCursor: () => true,
          }),
        ),
      ),
    );
    const publish = (event: OrchestrationV2DomainEvent) =>
      Queue.offer(live, { sequence: nextSequence++, commandId: null, event }).pipe(Effect.asVoid);
    return { ...peer, live, closed, publish };
  });

const serveBox = serveBoxWith(Layer.empty);

/** A, holding the link and relaying B's threads to its own clients. */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const answered = yield* Queue.unbounded<number>();
  const relay = yield* PeerThreadRelay.layer.pipe(
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(
      Layer.effect(
        HttpClient.HttpClient,
        Effect.map(
          HttpClient.HttpClient,
          HttpClient.tap((response) => Queue.offer(answered, response.status)),
        ),
      ).pipe(Layer.provide(FetchHttpClient.layer)),
    ),
    Layer.build,
  );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    settings: Context.get(linking, ServerSettings.ServerSettingsService),
    relay: Context.get(relay, PeerThreadRelay.PeerThreadRelay),
    /** The status of each answer the relay got, once its headers arrived. */
    answered,
  };
});

const encodeStreamItem = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);

it.effect("relays a linked thread's snapshot and live items, and stops when the client does", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");

      const received = yield* Queue.unbounded<unknown>();
      const subscription = yield* a.relay.subscribe(input).pipe(
        Stream.runForEach((item) => Queue.offer(received, item)),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(received)).toMatchObject({
        kind: "snapshot",
        snapshotSequence: 7,
        projection: { thread: { id: boxThread, title: "On the box" } },
      });
      yield* Queue.offer(b.live, archived(8));
      expect(yield* Queue.take(received)).toMatchObject({
        kind: "event",
        sequence: 8,
        event: { type: "thread.archived", threadId: boxThread },
      });

      // The client unsubscribing ends B's stream, not only A's relay of it.
      yield* Fiber.interrupt(subscription);
      yield* Deferred.await(b.closed);

      expect(yield* a.relay.historyPage({ ...input, cursor: "cursor-1" })).toMatchObject({
        hasMoreHistory: false,
        nextCursor: "cursor-1",
      });
      expect(yield* a.relay.item({ ...input, itemId: boxItem })).toEqual({ item: null });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells the client when the linked environment closes the stream", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const ended = yield* a.relay
        .subscribe(input)
        .pipe(Stream.runDrain, Effect.flip, Effect.forkScoped);
      yield* Queue.end(b.live);
      expect(yield* Fiber.join(ended)).toMatchObject({ reason: "unreachable", label: "Box" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("serves a thread only to a link's own session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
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
      const b = yield* serveBox;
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
        encodeStreamItem({ kind: "event", ...archived(9) }),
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

it.effect("gives up on an answer whose body never arrives", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const stalled = (status: number) =>
        Effect.succeed(
          HttpServerResponse.stream(
            Stream.make("{").pipe(Stream.concat(Stream.never), Stream.encodeText),
            { status, contentType: "application/json" },
          ),
        );
      const b = yield* servePeer(
        box,
        Layer.empty,
        Layer.mergeAll(
          HttpRouter.add("GET", PEER_LINK_THREAD_ITEM_ROUTE, stalled(200)),
          HttpRouter.add("GET", PEER_LINK_THREAD_HISTORY_ROUTE, stalled(403)),
        ),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);

      const item = yield* a.relay
        .item({ ...input, itemId: boxItem })
        .pipe(Effect.flip, Effect.forkScoped);
      expect(yield* Queue.take(a.answered)).toBe(200);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(item)).toMatchObject({ reason: "unreachable", label: "Box" });

      // A refusal is known by its status, so its body is not waited for either.
      const page = yield* a.relay
        .historyPage({ ...input, cursor: "cursor-1" })
        .pipe(Effect.flip, Effect.forkScoped);
      expect(yield* Queue.take(a.answered)).toBe(403);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(page)).toMatchObject({ reason: "rejected", label: "Box" });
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
        const richProjection = {
          ...boxProjection,
          turnItems: [turnItem],
          visibleTurnItems: [
            {
              sourceThreadId: boxThread,
              sourceItemId: turnItem.id,
              visibility: "local" as const,
              position: 0,
              item: turnItem,
            },
          ],
        };
        const live = yield* Queue.unbounded<OrchestrationV2StoredEvent, Cause.Done>();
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
        const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) => Effect.succeed(threadId === boxThread ? boxShell : null),
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshotWindow: () =>
            Effect.succeed({ snapshotSequence: 12, projection: richProjection } as never),
          streamStoredEventsFrom: () => Stream.fromQueue(live),
          getThreadHistoryPage: (_threadId, cursor) =>
            Effect.succeed({
              snapshotSequence: 12,
              items: richProjection.visibleTurnItems,
              hasMoreHistory: false,
              nextCursor: cursor,
            }),
          getTurnItem: () => Effect.succeed({ item: turnItem }),
        });
        const b = yield* servePeer(
          box,
          Layer.empty,
          Layer.mergeAll(LinkThreadHttp.layer, ServerHttp.layerHttpCompression, recordUrls),
        ).pipe(
          Effect.provide(
            Layer.merge(
              threads,
              Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
                eventLogId: "test-log",
                holdsCursor: () => true,
              }),
            ),
          ),
        );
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
        yield* Queue.offer(live, archived(13));
        const liveItem = yield* Queue.take(received);
        expect(liveItem).toMatchObject({
          kind: "event",
          sequence: 13,
          event: { type: "thread.archived", threadId: boxThread },
        });
        yield* Fiber.interrupt(subscription);

        const page = yield* a.relay.historyPage({ ...input, cursor: "cursor-compact" });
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
      const b = yield* serveBoxWith(recordUrls);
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
