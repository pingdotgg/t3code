import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { WebSocket } from "@effect/platform-node/NodeWS";
import {
  GUEST_MESSAGE_MAX_LENGTH,
  GUEST_ROUTE_PREFIX,
  GUEST_SHARE_PARAM,
  GuestShareId,
  type GuestShareView,
  GuestStreamEvent,
  guestSessionCookieName,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";

import { GuestShareAccessError, GuestShareService } from "./GuestShareService.ts";
import { layer as guestHttpLayer, readSubmission } from "./http.ts";

it.effect("keeps a JSON file a guest attaches as a file, not a form field", () =>
  Effect.gen(function* () {
    const form = new FormData();
    form.append("shareId", "share-1");
    form.append("text", "");
    form.append("file", new File(['{"a":1}'], "data.json", { type: "application/json" }));
    const request = HttpServerRequest.fromWeb(
      new Request("http://localhost/api/guest/messages?share=share-1", {
        method: "POST",
        body: form,
      }),
    );
    const submission = yield* readSubmission.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    );
    assert.deepEqual(
      submission?.uploads.map((upload) => [upload.name, upload.contentType]),
      [["data.json", "application/json"]],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps a multi-line form message within the length limit as the guest typed it", () =>
  Effect.gen(function* () {
    // At the limit with LF, over it once each line break is counted as CRLF.
    const lines = Array.from({ length: 50 }, () => "x".repeat(79));
    const text = lines.join("\n").padEnd(GUEST_MESSAGE_MAX_LENGTH, "x");
    const form = new FormData();
    form.append("shareId", "share-1");
    form.append("text", text);
    const request = HttpServerRequest.fromWeb(
      new Request("http://localhost/api/guest/messages?share=share-1", {
        method: "POST",
        body: form,
      }),
    );
    const submission = yield* readSubmission.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    );
    assert.strictEqual(submission?.fields.text, text);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const decodeGuestStreamEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(GuestStreamEvent)),
);

const sampleView: GuestShareView = {
  shareId: GuestShareId.make("share-1"),
  title: "Fix login",
  guestName: "Sam",
  expiresAt: "2026-10-24T10:00:00.000Z",
  messages: [],
  model: { driver: null, name: "gpt-5.4" },
};

const withGuestWsServer = (stream: GuestShareService["Service"]["stream"]) =>
  Effect.gen(function* () {
    yield* Layer.build(
      HttpRouter.serve(guestHttpLayer, { disableLogger: true, disableListenLog: true }).pipe(
        Layer.provide(Layer.mock(GuestShareService)({ stream })),
      ),
    );
    const server = yield* HttpServer.HttpServer;
    const baseUrl = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    return `${baseUrl}${GUEST_ROUTE_PREFIX}/ws?${GUEST_SHARE_PARAM}=share-1`;
  });

const waitForUnexpectedResponse = (url: string, headers?: Record<string, string>) =>
  Effect.callback<{ readonly statusCode: number | undefined; readonly body: string }>((resume) => {
    const socket = new WebSocket(url, headers ? { headers } : undefined);
    socket.once("open", () => {
      socket.terminate();
      resume(Effect.die("Expected WebSocket upgrade to be rejected"));
    });
    socket.once("unexpected-response", (_req, res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => {
        socket.terminate();
        resume(Effect.succeed({ statusCode: res.statusCode, body }));
      });
    });
    socket.once("error", () => {});
    return Effect.sync(() => socket.terminate());
  });

it.live("rejects unauthenticated or invalid share cookies on /api/guest/ws before upgrading", () =>
  Effect.gen(function* () {
    const wsUrl = yield* withGuestWsServer((session) =>
      session === "valid-token"
        ? Effect.succeed(Stream.empty)
        : Effect.fail(new GuestShareAccessError({ reason: "invalid" })),
    );

    const missing = yield* waitForUnexpectedResponse(wsUrl);
    assert.strictEqual(missing.statusCode, 403);
    assert.deepEqual(JSON.parse(missing.body), {
      reason: "invalid",
      message: new GuestShareAccessError({ reason: "invalid" }).message,
    });

    const invalid = yield* waitForUnexpectedResponse(wsUrl, {
      cookie: `${guestSessionCookieName("share-1")}=wrong-token`,
    });
    assert.strictEqual(invalid.statusCode, 403);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer)),
  ),
);

it.live(
  "streams snapshot and live updates over /api/guest/ws, answers ping with pong, and closes cleanly on end",
  () =>
    Effect.gen(function* () {
      const liveQueue = yield* Queue.unbounded<GuestStreamEvent, Cause.Done>();
      const wsUrl = yield* withGuestWsServer((session) => {
        if (session !== "valid-token") {
          return Effect.fail(new GuestShareAccessError({ reason: "invalid" }));
        }
        return Effect.succeed(
          Stream.fromIterable<GuestStreamEvent>([{ type: "view", view: sampleView }]).pipe(
            Stream.concat(Stream.fromQueue(liveQueue)),
          ),
        );
      });

      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(wsUrl, {
              headers: { cookie: `${guestSessionCookieName("share-1")}=valid-token` },
            }),
        ),
        (ws) => Effect.sync(() => ws.terminate()),
      );

      const incoming = yield* Queue.unbounded<string>();
      const closed = yield* Deferred.make<number>();
      socket.on("message", (data) => {
        Queue.offerUnsafe(incoming, typeof data === "string" ? data : data.toString("utf8"));
      });
      socket.once("close", (code) => {
        Deferred.doneUnsafe(closed, Effect.succeed(code));
      });

      const first = decodeGuestStreamEvent(yield* Queue.take(incoming));
      assert.deepEqual(first, { type: "view", view: sampleView });

      socket.send("ping");
      assert.strictEqual(yield* Queue.take(incoming), "pong");

      const updatedView: GuestShareView = { ...sampleView, title: "Updated title" };
      yield* Queue.offer(liveQueue, { type: "view", view: updatedView });
      assert.deepEqual(decodeGuestStreamEvent(yield* Queue.take(incoming)), {
        type: "view",
        view: updatedView,
      });

      yield* Queue.offer(liveQueue, { type: "ended" });
      yield* Queue.end(liveQueue);
      assert.deepEqual(decodeGuestStreamEvent(yield* Queue.take(incoming)), { type: "ended" });
      assert.strictEqual(yield* Deferred.await(closed), 1000);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer)),
    ),
);

it.live("cleans up the guest stream subscription when the /api/guest/ws client disconnects", () =>
  Effect.gen(function* () {
    const released = yield* Deferred.make<void>();
    const wsUrl = yield* withGuestWsServer(() =>
      Effect.succeed(
        Stream.unwrap(
          Effect.acquireRelease(
            Effect.succeed(
              Stream.fromIterable<GuestStreamEvent>([{ type: "view", view: sampleView }]).pipe(
                Stream.concat(Stream.never),
              ),
            ),
            () => Deferred.succeed(released, undefined).pipe(Effect.ignore),
          ),
        ),
      ),
    );

    const socket = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new WebSocket(wsUrl, {
            headers: { cookie: `${guestSessionCookieName("share-1")}=valid-token` },
          }),
      ),
      (ws) => Effect.sync(() => ws.terminate()),
    );
    const firstMessage = yield* Deferred.make<string>();
    socket.once("message", (data) => {
      Deferred.doneUnsafe(
        firstMessage,
        Effect.succeed(typeof data === "string" ? data : data.toString("utf8")),
      );
    });
    assert.deepEqual(decodeGuestStreamEvent(yield* Deferred.await(firstMessage)), {
      type: "view",
      view: sampleView,
    });

    socket.close(1000);
    yield* Deferred.await(released);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer)),
  ),
);
