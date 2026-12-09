import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { CHROME_NATIVE_MESSAGE_MAX_BYTES } from "@t3tools/shared/chromeExtension";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import * as ChromeExtensionBroker from "./ChromeExtensionBroker.ts";

const SECRET = Uint8Array.from({ length: 32 }, (_, index) => index * 7);
// What the native host sends: the secret file, encoded by Node.
const HOST_SECRET = Buffer.from(SECRET).toString("base64url");

const makeBroker = ChromeExtensionBroker.make.pipe(
  Effect.provide(
    Layer.mergeAll(
      NodeCrypto.layer,
      Layer.mock(ServerSecretStore)({ getOrCreateRandom: () => Effect.succeed(SECRET) }),
    ),
  ),
);

const makeChannel = Effect.gen(function* () {
  const inbound = yield* Queue.unbounded<Option.Option<string>>();
  const outbound = yield* Queue.unbounded<Record<string, unknown>>();
  const closed = yield* Deferred.make<void>();
  const channel: ChromeExtensionBroker.ChromeExtensionChannel = {
    receive: Queue.take(inbound),
    send: (frame) => Queue.offer(outbound, JSON.parse(frame)).pipe(Effect.asVoid),
    close: Deferred.succeed(closed, undefined).pipe(
      Effect.andThen(Queue.offer(inbound, Option.none())),
      Effect.asVoid,
    ),
  };
  return {
    channel,
    push: (frame: object) => Queue.offer(inbound, Option.some(JSON.stringify(frame))),
    next: Queue.take(outbound),
    closed: Deferred.await(closed),
  };
});

const hello = (secret: string, profile?: { key: string; label?: string; email?: string }) => ({
  type: "hello",
  secret,
  protocol: 1,
  version: "0.1.14",
  browser: { name: "Google Chrome", version: "143.0.1" },
  ...(profile === undefined ? {} : { profile }),
  host: { app: "Google Chrome Beta" },
});

const connect = (
  broker: Effect.Success<typeof makeBroker>,
  profile?: { key: string; label?: string; email?: string },
) =>
  Effect.gen(function* () {
    const host = yield* makeChannel;
    yield* broker.serve(host.channel).pipe(Effect.forkChild);
    yield* host.push(hello(HOST_SECRET, profile));
    expect(yield* host.next).toEqual({ type: "ready" });
    return host;
  });

const only = (broker: Effect.Success<typeof makeBroker>) =>
  broker.resolveProfile("status", undefined);

it.effect("relays a request to the extension the native host authenticated", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const host = yield* makeChannel;
    yield* broker.serve(host.channel).pipe(Effect.forkChild);
    yield* host.push(hello(HOST_SECRET));
    expect(yield* host.next).toEqual({ type: "ready" });
    expect(yield* broker.status).toEqual({
      connected: true,
      extensionVersion: "0.1.14",
      profiles: [
        {
          profile: "Chrome profile",
          browser: "Google Chrome Beta 143.0.1",
          extensionVersion: "0.1.14",
        },
      ],
    });

    const target = yield* only(broker);
    const invoked = yield* broker
      .invoke({ target, operation: "status", input: {} })
      .pipe(Effect.forkChild);
    const request = yield* host.next;
    expect(request).toMatchObject({ type: "request", operation: "status", input: {} });
    yield* host.push({ type: "response", id: request.id, ok: true, result: { tabs: [] } });
    expect(yield* Fiber.join(invoked)).toEqual({ tabs: [] });
  }),
);

it.effect("refuses a host with the wrong secret and stays disconnected", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const host = yield* makeChannel;
    yield* broker.serve(host.channel).pipe(Effect.forkChild);
    yield* host.push(hello(`${HOST_SECRET.slice(0, -1)}A`));
    expect(yield* host.next).toEqual({ type: "closed", reason: "rejected" });
    yield* host.closed;
    const failure = yield* only(broker).pipe(Effect.flip);
    expect(failure.reason).toBe("not_connected");
  }),
);

it.effect("a profile connecting again never takes over the one already connected", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const first = yield* connect(broker, { key: "work", email: "work@example.com" });
    yield* connect(broker, { key: "work", email: "work@example.com" });
    expect((yield* broker.profiles).map((target) => target.profile)).toEqual([
      "work@example.com",
      "work@example.com (2)",
    ]);

    const target = yield* broker.resolveProfile("open", "work@example.com");
    const invoked = yield* broker
      .invoke({ target, operation: "open", input: {} })
      .pipe(Effect.forkChild);
    const request = yield* first.next;
    expect(request).toMatchObject({ type: "request", operation: "open" });
    yield* first.push({ type: "response", id: request.id, ok: true, result: { tabId: 3 } });
    expect(yield* Fiber.join(invoked)).toEqual({ tabId: 3 });
  }),
);

it.effect("several profiles stay connected and requests go to the one asked for", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const personal = yield* connect(broker, {
      key: "a",
      label: "work",
      email: "user@example.com",
    });
    const work = yield* connect(broker, { key: "b", email: "front@clinic.example" });

    const ambiguous = yield* only(broker).pipe(Effect.flip);
    expect(ambiguous.reason).toBe("profile_ambiguous");
    expect(ambiguous.message).toContain('"work" (user@example.com)');
    expect(ambiguous.message).toContain('"front@clinic.example"');

    const target = yield* broker.resolveProfile("open", "FRONT@clinic.example");
    expect(target.profile).toBe("front@clinic.example");
    const invoked = yield* broker
      .invoke({ target, operation: "open", input: {} })
      .pipe(Effect.forkChild);
    const request = yield* work.next;
    yield* work.push({ type: "response", id: request.id, ok: true, result: { tabId: 7 } });
    expect(yield* Fiber.join(invoked)).toEqual({ tabId: 7 });

    // Renaming in the popup applies without a reconnect.
    const before = yield* broker.resolveProfile("status", "user@example.com");
    yield* personal.push({ type: "profile", label: "Personal", email: "user@example.com" });
    // Frames are read in order, so a later response proves the rename was applied.
    const roundTrip = yield* broker
      .invoke({ target: before, operation: "status", input: {} })
      .pipe(Effect.forkChild);
    const ping = yield* personal.next;
    yield* personal.push({ type: "response", id: ping.id, ok: true, result: null });
    yield* Fiber.join(roundTrip);
    const renamed = yield* broker.resolveProfile("status", "personal");
    expect(renamed.key).toBe("a");
    expect(renamed.profile).toBe("Personal");

    const missing = yield* broker.resolveProfile("status", "nobody").pipe(Effect.flip);
    expect(missing.reason).toBe("profile_not_found");
    expect(missing.message).toContain('"Personal" (user@example.com)');
  }),
);

it.effect("passes the extension's failure reason through", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const host = yield* connect(broker);
    const target = yield* only(broker);
    const invoked = yield* broker
      .invoke<null>({ target, operation: "act", input: { tabId: 4 } })
      .pipe(Effect.flip, Effect.forkChild);
    const request = yield* host.next;
    yield* host.push({ type: "response", id: request.id, ok: false, reason: "tab_not_allowed" });
    const failure = yield* Fiber.join(invoked);
    expect(failure.reason).toBe("tab_not_allowed");
    expect(failure.message).toContain("this chat's tab group");
  }),
);

it.effect("sends a file in pieces Chrome accepts, ahead of the request that uses it", () =>
  Effect.gen(function* () {
    const bytes = Uint8Array.from({ length: 1_300_000 }, (_, index) => (index * 31) % 251);
    const frames = ChromeExtensionBroker.blobFrames({ id: "blob-1", bytes });
    expect(frames.map((frame) => (frame.type === "blob" ? frame.last : undefined))).toEqual([
      false,
      false,
      true,
    ]);
    for (const frame of frames) {
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(
        CHROME_NATIVE_MESSAGE_MAX_BYTES,
      );
    }
    const joined = frames.map((frame) => (frame.type === "blob" ? frame.data : "")).join("");
    expect(Buffer.from(joined, "base64").equals(Buffer.from(bytes))).toBe(true);

    const broker = yield* makeBroker;
    const host = yield* connect(broker);
    const target = yield* only(broker);
    const invoked = yield* broker
      .invoke({
        target,
        operation: "act",
        input: { image: { blob: "blob-2" } },
        blobs: [{ id: "blob-2", bytes: bytes.subarray(0, 10) }],
      })
      .pipe(Effect.forkChild);
    expect(yield* host.next).toMatchObject({ type: "blob", id: "blob-2", index: 0, last: true });
    const request = yield* host.next;
    expect(request).toMatchObject({ type: "request", operation: "act" });
    yield* host.push({ type: "response", id: request.id, ok: true, result: { via: "page" } });
    expect(yield* Fiber.join(invoked)).toEqual({ via: "page" });
  }),
);

it.effect("tells the extension to stop work the server stopped waiting for", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const host = yield* connect(broker);
    const target = yield* only(broker);
    const invoked = yield* broker
      .invoke({ target, operation: "act", input: { tabId: 4 } })
      .pipe(Effect.forkChild);
    const request = yield* host.next;
    yield* Fiber.interrupt(invoked);
    expect(yield* host.next).toEqual({ type: "cancel", id: request.id });
  }),
);

it.effect("asks every connected profile to release a chat's tabs", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const host = yield* connect(broker);
    const released = yield* broker
      .releaseChat({ id: "thread-1", title: "Flights" })
      .pipe(Effect.forkChild);
    const request = yield* host.next;
    expect(request).toMatchObject({
      type: "request",
      operation: "release",
      input: { thread: { id: "thread-1" } },
    });
    yield* host.push({ type: "response", id: request.id, ok: true, result: null });
    yield* Fiber.join(released);
  }),
);
