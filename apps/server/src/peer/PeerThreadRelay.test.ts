import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  EnvironmentId,
  EventId,
  type OrchestrationV2StoredEvent,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
  type PeerLinkThreadReadError,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  TeamRelayError,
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
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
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

const archived = (sequence: number): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:${sequence}`),
    type: "thread.archived",
    threadId: boxThread,
    occurredAt: DateTime.makeUnsafe(0),
    payload: boxProjection.thread,
  },
});

/**
 * B, serving one thread to its links: `live` feeds the thread's live events, and `closed`
 * completes when B's stream of them is torn down.
 */
const serveBox = Effect.gen(function* () {
  const live = yield* Queue.unbounded<OrchestrationV2StoredEvent, Cause.Done>();
  const closed = yield* Deferred.make<void>();
  const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) => Effect.succeed(threadId === boxThread ? boxShell : null),
    ensureLegacyTranscript: () => Effect.void,
    getThreadSnapshotWindow: () =>
      Effect.succeed({ snapshotSequence: 7, projection: boxProjection } as never),
    streamStoredEventsFrom: () =>
      Stream.fromQueue(live).pipe(Stream.ensuring(Deferred.succeed(closed, undefined))),
    getThreadHistoryPage: (_threadId, cursor) =>
      Effect.succeed({ snapshotSequence: 7, items: [], hasMoreHistory: false, nextCursor: cursor }),
    getTurnItem: () => Effect.succeed({ item: null }),
  });
  const peer = yield* servePeer(box, Layer.empty, LinkThreadHttp.layer).pipe(
    Effect.provide(
      Layer.merge(threads, Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({})),
    ),
  );
  return { ...peer, live, closed };
});

/** A, holding the link and relaying B's threads to its own clients. */
const makeLaptopWith = <E = never>(
  extra: Layer.Layer<ManagedPolicy.ManagedPolicy | TeamRelay.TeamRelay, E> = Layer.empty as never,
) =>
  Effect.gen(function* () {
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const answered = yield* Queue.unbounded<number>();
    const relay = yield* PeerThreadRelay.layer.pipe(
      Layer.provide(extra),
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

const makeLaptop = makeLaptopWith();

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
            Layer.merge(threads, Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({})),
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
          expect(defaultFirst.turnItemsOmitLocalVisible).toBeUndefined();
          expect(defaultFirst.projection.turnItems).toHaveLength(1);
        }
        yield* Fiber.interrupt(defaultSub);

        const received = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const subscription = yield* a.relay
          .subscribe({ ...input, acceptCompactTurnItems: true, acceptDedupedBodies: true })
          .pipe(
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
            const b = yield* serveBox;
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
            yield* Queue.offer(b.live, archived(8));
            yield* Queue.offer(b.live, archived(9));
            expect(yield* Queue.take(received)).toMatchObject({ kind: "event", sequence: 8 });
            expect(yield* Queue.take(received)).toMatchObject({ kind: "event", sequence: 9 });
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
            yield* Queue.offer(b.live, archived(10));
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
        const b = yield* serveBox;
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

        yield* Queue.offer(b.live, archived(11));
        expect(yield* Queue.take(received)).toMatchObject({ kind: "event", sequence: 11 });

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
      const b = yield* serveBox;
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

      yield* Queue.offer(b.live, archived(12));
      expect(yield* Queue.take(received)).toMatchObject({ kind: "event", sequence: 12 });

      yield* Fiber.interrupt(subscription);
      yield* Deferred.await(b.closed);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
