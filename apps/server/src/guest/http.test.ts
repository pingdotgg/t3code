import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  GUEST_ACTION_ROUTE,
  GUEST_HISTORY_ROUTE,
  GUEST_ROUTE_PREFIX,
  GUEST_SHARE_PARAM,
  type GuestActionRequest,
  GuestShareId,
  type GuestSubmitRequest,
  GuestStreamEvent,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunId,
  ThreadId,
  guestSessionCookieName,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter } from "effect/http";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { buildBoundedThreadStreamSnapshot } from "../orchestration-v2/ThreadStream.ts";
import { GuestShareAccessError, GuestShareService } from "./GuestShareService.ts";
import * as GuestHttp from "./http.ts";

const decodeGuestStreamEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(GuestStreamEvent)),
);
const decodeHistoryPage = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);
const decodeTurnItem = Schema.decodeUnknownEffect(OrchestrationV2TurnItem);

const unused = (method: string) => () => Effect.die("Unused guest HTTP method " + method);

it.effect("negotiates compact guest SSE snapshots and history pages on the wire", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const shareId = GuestShareId.make("share-compact");
      const threadId = ThreadId.make("thread:guest-compact");
      const now = DateTime.makeUnsafe("2026-10-05T00:00:00.000Z");
      const base = idleThreadProjection(liveThreadShell(threadId, { activeRunId: null }));
      const turnItem = yield* decodeTurnItem({
        id: "item:guest-1",
        threadId,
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
        messageId: "msg:guest-1",
        text: "Compact guest wire check",
        streaming: false,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      });
      const projection = {
        ...base,
        turnItems: [turnItem],
        visibleTurnItems: [
          {
            sourceThreadId: threadId,
            sourceItemId: turnItem.id,
            visibility: "local" as const,
            position: 0,
            item: turnItem,
          },
        ],
      };
      const seenStreamOptions: Array<Parameters<GuestShareService["Service"]["stream"]>[1]> = [];
      const layerApp = GuestHttp.layer.pipe(
        Layer.provideMerge(
          Layer.succeed(
            GuestShareService,
            GuestShareService.of({
              create: unused("create"),
              redeem: unused("redeem"),
              check: unused("check"),
              submit: unused("submit"),
              act: unused("act"),
              skills: unused("skills"),
              stream: (_session, options) => {
                seenStreamOptions.push(options);
                return Effect.succeed(
                  Stream.succeed<GuestStreamEvent>({
                    type: "thread",
                    item: buildBoundedThreadStreamSnapshot({
                      snapshotSequence: 4,
                      projection,
                      ...(options?.compactTurnItems === true ? { compactTurnItems: true } : {}),
                      ...(options?.dedupeBodies === true ? { dedupeBodies: true } : {}),
                      ...(options?.compactIds === true ? { compactIds: true } : {}),
                    }),
                  }),
                );
              },
              render: unused("render"),
              item: unused("item"),
              history: () =>
                Effect.succeed({
                  snapshotSequence: 4,
                  items: projection.visibleTurnItems,
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              commandOutput: unused("commandOutput"),
              attachment: unused("attachment"),
              media: unused("media"),
            }),
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layerDigest),
        ),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(layerApp, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const cookie = `${guestSessionCookieName(shareId)}=session-token`;

      // Default requests without opt-in flags stay uncompacted for older guest pages.
      const defaultStreamResponse = yield* Effect.promise(() =>
        handler(
          new Request(
            `http://localhost${GUEST_ROUTE_PREFIX}/stream?${GUEST_SHARE_PARAM}=${shareId}`,
            { headers: { cookie } },
          ),
        ),
      );
      assert.strictEqual(defaultStreamResponse.status, 200);
      assert.strictEqual(
        defaultStreamResponse.headers.get("cache-control"),
        "no-store, no-transform",
      );
      const defaultSseText = yield* Effect.promise(() => defaultStreamResponse.text());
      const defaultDataLine = defaultSseText.split("\n").find((line) => line.startsWith("data: "));
      assert.isDefined(defaultDataLine);
      const defaultRawEvent = JSON.parse(defaultDataLine!.slice("data: ".length)) as {
        readonly item: { readonly ids?: ReadonlyArray<string> };
      };
      assert.isUndefined(defaultRawEvent.item.ids);
      const defaultDecodedEvent = decodeGuestStreamEvent(defaultDataLine!.slice("data: ".length));
      if (defaultDecodedEvent.type !== "thread" || defaultDecodedEvent.item.kind !== "snapshot") {
        return assert.fail("Expected a thread snapshot event.");
      }
      assert.isUndefined(defaultDecodedEvent.item.turnItemsOmitLocalVisible);
      assert.strictEqual(defaultDecodedEvent.item.projection.turnItems.length, 1);

      const streamResponse = yield* Effect.promise(() =>
        handler(
          new Request(
            `http://localhost${GUEST_ROUTE_PREFIX}/stream?${GUEST_SHARE_PARAM}=${shareId}&compactTurnItems=1&dedupeBodies=1&compactIds=1`,
            {
              headers: { cookie },
            },
          ),
        ),
      );
      assert.strictEqual(streamResponse.status, 200);
      assert.strictEqual(streamResponse.headers.get("cache-control"), "no-store, no-transform");
      const sseText = yield* Effect.promise(() => streamResponse.text());
      const dataLine = sseText.split("\n").find((line) => line.startsWith("data: "));
      assert.isDefined(dataLine);
      const rawEventJson = dataLine!.slice("data: ".length);
      const rawEvent = JSON.parse(rawEventJson) as {
        readonly item: { readonly ids?: ReadonlyArray<string> };
      };
      assert.isArray(rawEvent.item.ids);
      const decodedEvent = decodeGuestStreamEvent(rawEventJson);
      if (decodedEvent.type !== "thread" || decodedEvent.item.kind !== "snapshot") {
        return assert.fail("Expected a thread snapshot event.");
      }
      assert.strictEqual(decodedEvent.item.turnItemsOmitLocalVisible, true);
      assert.strictEqual(decodedEvent.item.projection.turnItems.length, 0);
      assert.strictEqual(decodedEvent.item.projection.visibleTurnItems[0]?.item.id, turnItem.id);
      assert.deepStrictEqual(seenStreamOptions, [
        { compactTurnItems: false, dedupeBodies: false, compactIds: false },
        { compactTurnItems: true, dedupeBodies: true, compactIds: true },
      ]);

      const defaultHistoryResponse = yield* Effect.promise(() =>
        handler(
          new Request(
            `http://localhost${GUEST_HISTORY_ROUTE}?${GUEST_SHARE_PARAM}=${shareId}&cursor=c1`,
            { headers: { cookie } },
          ),
        ),
      );
      assert.strictEqual(defaultHistoryResponse.status, 200);
      const defaultRawHistory = (yield* Effect.promise(() => defaultHistoryResponse.json())) as {
        readonly ids?: ReadonlyArray<string>;
      };
      assert.isUndefined(defaultRawHistory.ids);

      const historyResponse = yield* Effect.promise(() =>
        handler(
          new Request(
            `http://localhost${GUEST_HISTORY_ROUTE}?${GUEST_SHARE_PARAM}=${shareId}&cursor=c1&compactIds=1`,
            { headers: { cookie } },
          ),
        ),
      );
      assert.strictEqual(historyResponse.status, 200);
      const rawHistory = (yield* Effect.promise(() => historyResponse.json())) as {
        readonly ids?: ReadonlyArray<string>;
      };
      assert.isArray(rawHistory.ids);
      const decodedHistory = decodeHistoryPage(rawHistory);
      assert.strictEqual(decodedHistory.items[0]?.item.id, turnItem.id);
    }),
  ),
);

it.effect(
  "renews the guest cookie and decodes large messages and actions only for the named share",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const shareId = GuestShareId.make("guest-wire");
        const token = "guest-session";
        const cookie = `${guestSessionCookieName(shareId)}=${token}`;
        const legacyExpiry = DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 90 }));
        const messages: GuestSubmitRequest[] = [];
        const actions: GuestActionRequest[] = [];
        const layer = GuestHttp.layer.pipe(
          Layer.provideMerge(
            Layer.succeed(
              GuestShareService,
              GuestShareService.of({
                create: unused("create"),
                stream: unused("stream"),
                render: unused("render"),
                item: unused("item"),
                history: unused("history"),
                commandOutput: unused("commandOutput"),
                attachment: unused("attachment"),
                media: unused("media"),
                skills: unused("skills"),
                redeem: ({ credential }) =>
                  Effect.succeed({
                    shareId,
                    token,
                    permission: "full" as const,
                    expiresAt: credential === "legacy" ? legacyExpiry : null,
                  }),
                check: (session) =>
                  session === token
                    ? Effect.succeed({ permission: "full" as const, expiresAt: null })
                    : session === "trusted-session"
                      ? Effect.succeed({ permission: "trusted" as const, expiresAt: null })
                      : Effect.fail(new GuestShareAccessError({ reason: "invalid" })),
                submit: (_, fields) =>
                  fields.text.length > 120_000
                    ? Effect.fail(new GuestShareAccessError({ reason: "too_long" }))
                    : Effect.sync(() => {
                        messages.push(fields);
                      }),
                act: (_, fields) =>
                  fields.type === "queue.hold"
                    ? Effect.fail(new GuestShareAccessError({ reason: "forbidden" }))
                    : Effect.sync(() => {
                        actions.push(fields);
                      }),
              }),
            ),
          ),
          Layer.provideMerge(
            Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layerDigest),
          ),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(layer, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));
        const context = yield* Effect.context<never>();
        const send = (path: string, body?: FormData | object, authenticated = true) =>
          Effect.promise(() =>
            handler(
              new Request(`http://localhost${path}?share=${shareId}`, {
                method: body === undefined ? "GET" : "POST",
                headers: {
                  ...(authenticated ? { cookie } : {}),
                  ...(body instanceof FormData ? {} : { "content-type": "application/json" }),
                },
                ...(body === undefined
                  ? {}
                  : { body: body instanceof FormData ? body : JSON.stringify(body) }),
              }),
              context,
            ),
          );
        const redeem = `${GUEST_ROUTE_PREFIX}/redeem`;
        for (const response of [
          yield* send(redeem, { credential: "invite", name: "Sam" }, false),
          yield* send(`${GUEST_ROUTE_PREFIX}/session`),
        ]) {
          assert.equal(response.status, 204);
          const header = response.headers.get("set-cookie") ?? "";
          for (const part of [
            cookie,
            "max-age=34560000",
            "path=/api/guest",
            "httponly",
            "secure",
            "samesite=strict",
          ]) {
            assert.include(header.toLowerCase(), part);
          }
        }
        const legacy = yield* send(redeem, { credential: "legacy", name: "Sam" }, false);
        assert.include(legacy.headers.get("set-cookie")?.toLowerCase() ?? "", "max-age=90;");
        const text = "x".repeat(80_000);
        const expectTooLarge = Effect.fn(function* (response: Response) {
          assert.equal(response.status, 400);
          assert.propertyVal(yield* Effect.promise(() => response.json()), "reason", "too_large");
        });
        yield* expectTooLarge(yield* send(redeem, { credential: text, name: "Sam" }, false));
        yield* expectTooLarge(
          yield* Effect.promise(() =>
            handler(
              new Request("http://localhost" + redeem, {
                method: "POST",
                headers: { "content-length": String(64 * 1024 + 1) },
              }),
            ),
          ),
        );
        const path = `${GUEST_ROUTE_PREFIX}/messages`;
        assert.equal((yield* send(path, { shareId, text })).status, 204);
        assert.equal((yield* send(path, { shareId: "other", text })).status, 400);
        assert.equal((yield* send(path, {}, false)).status, 403);
        const oversized = "x".repeat(1024 * 1024);
        yield* expectTooLarge(yield* send(path, { shareId, text: oversized }));
        yield* expectTooLarge(
          yield* send(GUEST_ACTION_ROUTE, {
            shareId,
            type: "queued_run.edit",
            runId: "run",
            text: oversized,
          }),
        );
        const nonFullAction = yield* Effect.promise(() =>
          handler(
            new Request(`http://localhost${GUEST_ACTION_ROUTE}?share=${shareId}`, {
              method: "POST",
              headers: {
                cookie: `${guestSessionCookieName(shareId)}=trusted-session`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                shareId,
                type: "queued_run.edit",
                runId: "run",
                text: oversized,
              }),
            }),
            context,
          ),
        );
        assert.equal(nonFullAction.status, 403);
        assert.propertyVal(
          yield* Effect.promise(() => nonFullAction.json()),
          "reason",
          "forbidden",
        );
        const data = new FormData();
        data.set("shareId", shareId);
        data.set("text", text);
        data.set("dispatchMode", "queue_after_active");
        data.set("explicitQueue", "true");
        const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test" };
        data.set("modelSelection", JSON.stringify(modelSelection));
        assert.equal((yield* send(path, data)).status, 204);
        assert.deepEqual(
          messages.map((message) => message.text),
          [text, text],
        );
        assert.deepInclude(messages[1], {
          dispatchMode: "queue_after_active",
          explicitQueue: true,
          modelSelection,
        });
        data.set("modelSelection", "{");
        assert.equal((yield* send(path, data)).status, 400);
        const large = yield* send(path, { shareId, text: text + text });
        assert.equal(large.status, 400);
        assert.propertyVal(yield* Effect.promise(() => large.json()), "reason", "too_long");
        const edit: GuestActionRequest = {
          shareId,
          type: "queued_run.edit",
          runId: RunId.make("run"),
          text,
        };
        assert.equal((yield* send(GUEST_ACTION_ROUTE, edit)).status, 204);
        assert.equal((yield* send(GUEST_ACTION_ROUTE, { ...edit, shareId: "other" })).status, 400);
        assert.equal(
          (yield* send(GUEST_ACTION_ROUTE, { shareId, type: "queue.hold" })).status,
          403,
        );
        assert.equal((yield* send(GUEST_ACTION_ROUTE, {}, false)).status, 403);
        assert.deepEqual(actions, [edit]);
      }),
    ),
);
