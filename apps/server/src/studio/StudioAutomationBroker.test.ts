import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import type {
  StudioAutomationRequest,
  StudioAutomationStreamEvent,
  StudioHostStatus,
  StudioTabStatus,
} from "@t3tools/contracts/studio";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as StudioAutomationBroker from "./StudioAutomationBroker.ts";

const makeBroker = StudioAutomationBroker.make.pipe(Effect.provide(NodeCrypto.layer));

const tab = (overrides: Partial<StudioTabStatus> = {}): StudioTabStatus => ({
  tabId: "studio:1",
  ownerThreadId: "thread-1",
  sharedWith: [],
  appId: "photocraft",
  documentPath: null,
  dirty: false,
  files: true,
  api: true,
  ...overrides,
});

const status = (overrides: Partial<StudioHostStatus> = {}): StudioHostStatus => ({
  focused: false,
  tabs: [],
  ...overrides,
});

interface Delivered extends StudioAutomationRequest {
  readonly clientId: string;
  readonly connectionId: string;
}

type Broker = StudioAutomationBroker.StudioAutomationBroker["Service"];

/** Connects a host, reports its status and collects the requests it receives. */
const connectHost = Effect.fn(function* (
  broker: Broker,
  clientId: string,
  hostStatus: StudioHostStatus | null,
  delivered: Queue.Queue<Delivered>,
) {
  const connected = yield* Queue.unbounded<string>();
  yield* Stream.runForEach(broker.connect({ clientId }), (event: StudioAutomationStreamEvent) =>
    event.type === "connected"
      ? Queue.offer(connected, event.connectionId)
      : Queue.offer(delivered, { ...event.request, clientId, connectionId: event.connectionId }),
  ).pipe(Effect.forkScoped);
  const connectionId = yield* Queue.take(connected);
  if (hostStatus) yield* broker.report({ clientId, connectionId, status: hostStatus });
  return connectionId;
});

const answer = (broker: Broker, request: Delivered, result: unknown) =>
  broker.respond({
    clientId: request.clientId,
    connectionId: request.connectionId,
    requestId: request.requestId,
    ok: true,
    result,
  });

it.effect("opens in the window holding the thread's tab, else the most recently focused", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();
    const older = yield* connectHost(broker, "older", status(), delivered);
    yield* connectHost(broker, "newer", status(), delivered);

    const routedTo = Effect.fn(function* (threadId: string) {
      const call = yield* broker
        .invoke({ threadId, operation: "open", appId: "photocraft" })
        .pipe(Effect.forkScoped);
      const request = yield* Queue.take(delivered);
      yield* answer(broker, request, null);
      yield* Fiber.join(call);
      return request.clientId;
    });

    expect(yield* routedTo("thread-1")).toBe("newer");
    yield* broker.report({
      clientId: "older",
      connectionId: older,
      status: status({ focused: true }),
    });
    yield* connectHost(broker, "newest", status(), delivered);
    // Focus is remembered after the window loses it.
    yield* broker.report({ clientId: "older", connectionId: older, status: status() });
    expect(yield* routedTo("thread-1")).toBe("older");
    // Another thread's tab never draws a thread's open.
    yield* connectHost(
      broker,
      "other-thread",
      status({ focused: true, tabs: [tab({ ownerThreadId: "thread-2" })] }),
      delivered,
    );
    expect(yield* routedTo("thread-1")).toBe("other-thread");
    yield* connectHost(broker, "mine", status({ tabs: [tab()] }), delivered);
    expect(yield* routedTo("thread-1")).toBe("mine");
    expect(yield* routedTo("thread-3")).toBe("other-thread");
  }),
);

it.effect("sends a thread's request only to a tab it owns or that is shared with it", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();
    const shared = tab({ ownerThreadId: "thread-1", sharedWith: ["thread-2"] });
    const host = yield* connectHost(
      broker,
      "client-1",
      status({ focused: true, tabs: [shared] }),
      delivered,
    );
    yield* connectHost(
      broker,
      "client-2",
      status({ tabs: [tab({ ownerThreadId: "thread-3" })] }),
      delivered,
    );

    const routedTo = Effect.fn(function* (threadId: string) {
      const call = yield* broker
        .invoke({ threadId, operation: "request", method: "engine.commands" })
        .pipe(Effect.forkScoped);
      const request = yield* Queue.take(delivered);
      yield* answer(broker, request, []);
      yield* Fiber.join(call);
      return request.clientId;
    });
    expect(yield* routedTo("thread-1")).toBe("client-1");
    expect(yield* routedTo("thread-2")).toBe("client-1");
    expect(yield* routedTo("thread-3")).toBe("client-2");

    const stranger = yield* broker
      .invoke({ threadId: "thread-4", operation: "request", method: "engine.commands" })
      .pipe(Effect.asVoid, Effect.flip);
    expect(stranger).toMatchObject({ reason: "not-open" });

    // Stop sharing: thread-2 no longer reaches the tab.
    yield* broker.report({
      clientId: "client-1",
      connectionId: host,
      status: status({ tabs: [{ ...shared, sharedWith: [] }] }),
    });
    const revoked = yield* broker
      .invoke({ threadId: "thread-2", operation: "request", method: "engine.commands" })
      .pipe(Effect.asVoid, Effect.flip);
    expect(revoked).toMatchObject({ reason: "not-open" });
    expect(yield* Queue.size(delivered)).toBe(0);
  }),
);

it.effect("sends open to a window without the thread's tab and returns its answer", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();
    yield* connectHost(broker, "client-1", status(), delivered);

    const call = yield* broker
      .invoke({ threadId: "thread-1", operation: "open", appId: "vectorcraft", path: "a.svg" })
      .pipe(Effect.forkScoped);
    const request = yield* Queue.take(delivered);
    expect(request).toMatchObject({
      requestId: "studio-0",
      operation: "open",
      threadId: "thread-1",
      appId: "vectorcraft",
      path: "a.svg",
      timeoutMs: 120_000,
    });
    const opened = tab({ appId: "vectorcraft" });
    yield* answer(broker, request, opened);
    expect(yield* Fiber.join(call)).toEqual(opened);

    // The open's answer is the new tab: a command can follow before the window's next report.
    const run = yield* broker
      .invoke({ threadId: "thread-1", operation: "request", method: "commands" })
      .pipe(Effect.forkScoped);
    const command = yield* Queue.take(delivered);
    yield* answer(broker, command, ["shape.add"]);
    expect(yield* Fiber.join(run)).toEqual(["shape.add"]);
  }),
);

it.effect("sends a chat attachment's import to the caller's tab of that app", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();
    const sound = tab({ appId: "soundcraft" });
    yield* connectHost(broker, "client-1", status({ tabs: [sound] }), delivered);

    const attachment = {
      id: "thread-1-00000000-0000-4000-8000-000000000001-wav",
      name: "song.wav",
    };
    const call = yield* broker
      .invoke({
        threadId: "thread-1",
        operation: "open",
        appId: "soundcraft",
        import: true,
        attachment,
        expectAppId: "soundcraft",
      })
      .pipe(Effect.forkScoped);
    const request = yield* Queue.take(delivered);
    expect(request).toMatchObject({ operation: "open", import: true, attachment });
    expect(request).not.toHaveProperty("path");
    yield* answer(broker, request, sound);
    expect(yield* Fiber.join(call)).toEqual(sound);
  }),
);

it.effect("explains why a request cannot run", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();

    const noHost = yield* broker
      .invoke({ threadId: "thread-1", operation: "status" })
      .pipe(Effect.asVoid, Effect.flip);
    expect(noHost).toMatchObject({
      reason: "no-host",
      message: "No Hub window is connected to this environment. Ask the user to open The Hub.",
    });

    yield* connectHost(broker, "client-1", status({ focused: true }), delivered);
    const notOpen = yield* broker
      .invoke({ threadId: "thread-1", operation: "request", method: "engine.execute" })
      .pipe(Effect.asVoid, Effect.flip);
    expect(notOpen).toMatchObject({
      reason: "not-open",
      message: "This thread has no Studio tab open. Call studio_open_app first.",
    });

    yield* connectHost(
      broker,
      "client-2",
      status({ tabs: [tab({ appId: "figcraft", api: false })] }),
      delivered,
    );
    const unsupported = yield* broker
      .invoke({ threadId: "thread-1", operation: "request", method: "engine.execute" })
      .pipe(Effect.asVoid, Effect.flip);
    expect(unsupported).toMatchObject({
      reason: "unsupported",
      message:
        "FigCraft in this Hub can't take agent commands yet (its version has no command API).",
    });

    // The expected app is checked on the caller's own tabs, before anything is sent: another
    // thread's tab showing that app in the same window does not count.
    yield* connectHost(
      broker,
      "client-3",
      status({
        tabs: [
          tab({ tabId: "studio:3", ownerThreadId: "thread-3", appId: "soundcraft" }),
          tab({ tabId: "studio:4", ownerThreadId: "thread-4", appId: "vectorcraft" }),
        ],
      }),
      delivered,
    );
    const wrongApp = yield* broker
      .invoke({
        threadId: "thread-3",
        operation: "request",
        method: "engine.execute",
        expectAppId: "vectorcraft",
      })
      .pipe(Effect.asVoid, Effect.flip);
    expect(wrongApp).toMatchObject({
      reason: "wrong-app",
      message: "SoundCraft is open, not VectorCraft. Call studio_open_app first.",
    });
    expect(yield* Queue.size(delivered)).toBe(0);
  }),
);

it.effect("passes the host's failure sentence to the agent", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();
    yield* connectHost(broker, "client-1", status({ tabs: [tab()] }), delivered);

    const call = yield* broker
      .invoke({ threadId: "thread-1", operation: "request", method: "engine.execute" })
      .pipe(Effect.asVoid, Effect.flip, Effect.forkScoped);
    const request = yield* Queue.take(delivered);
    yield* broker.respond({
      clientId: request.clientId,
      connectionId: request.connectionId,
      requestId: request.requestId,
      ok: false,
      error: "No layer is selected.",
    });
    expect(yield* Fiber.join(call)).toMatchObject({
      reason: "app-error",
      message: "No layer is selected.",
    });
  }),
);

it.effect("refuses a request past the window's pending limit without sending it", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();
    yield* connectHost(broker, "client-1", status({ tabs: [tab()] }), delivered);

    for (let index = 0; index < 32; index += 1) {
      yield* broker.invoke({ threadId: "thread-1", operation: "status" }).pipe(Effect.forkScoped);
      yield* Queue.take(delivered);
    }
    const busy = yield* broker
      .invoke({ threadId: "thread-1", operation: "status" })
      .pipe(Effect.asVoid, Effect.flip);
    expect(busy).toMatchObject({
      reason: "busy",
      message:
        "Studio has too many requests waiting in that window; nothing was sent. Wait a moment and retry.",
    });
    expect(yield* Queue.size(delivered)).toBe(0);
  }),
);

it.effect("times out after the request's timeout plus grace", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();
    yield* connectHost(broker, "client-1", status({ tabs: [tab()] }), delivered);

    const call = yield* broker
      .invoke({ threadId: "thread-1", operation: "status" })
      .pipe(Effect.asVoid, Effect.flip, Effect.forkScoped);
    const request = yield* Queue.take(delivered);
    expect(request.timeoutMs).toBe(30_000);
    yield* TestClock.adjust("30 seconds");
    expect(call.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(call)).toMatchObject({ reason: "timeout" });

    // A late answer for a dropped request is ignored.
    yield* answer(broker, request, status());
  }),
);

it.effect("fails pending requests when a newer connection replaces the host", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();
    const first = yield* connectHost(broker, "client-1", status({ tabs: [tab()] }), delivered);

    const call = yield* broker
      .invoke({ threadId: "thread-1", operation: "status" })
      .pipe(Effect.asVoid, Effect.flip, Effect.forkScoped);
    yield* Queue.take(delivered);
    const second = yield* connectHost(broker, "client-1", null, delivered);

    expect(second).not.toBe(first);
    expect(yield* Fiber.join(call)).toMatchObject({ reason: "disconnected" });
    // The replacement has not reported yet, and the old connection's report is ignored.
    yield* broker.report({ clientId: "client-1", connectionId: first, status: status() });
    expect(yield* broker.hosts).toEqual([]);
  }),
);

it.effect("ignores an answer from a different connection", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();
    yield* connectHost(broker, "client-1", status({ tabs: [tab()] }), delivered);

    const call = yield* broker
      .invoke({ threadId: "thread-1", operation: "status" })
      .pipe(Effect.forkScoped);
    const request = yield* Queue.take(delivered);
    yield* answer(broker, { ...request, connectionId: "someone-else" }, "wrong");
    yield* Effect.yieldNow;
    expect(call.pollUnsafe()).toBeUndefined();
    yield* answer(broker, request, "right");
    expect(yield* Fiber.join(call)).toBe("right");
  }),
);

it.effect("forgets a host whose stream ends and fails its pending requests", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();
    const host = yield* Stream.runForEach(broker.connect({ clientId: "client-1" }), (event) =>
      event.type === "connected"
        ? broker.report({
            clientId: "client-1",
            connectionId: event.connectionId,
            status: status({ tabs: [tab()] }),
          })
        : Queue.offer(delivered, {
            ...event.request,
            clientId: "client-1",
            connectionId: event.connectionId,
          }),
    ).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;
    expect(yield* broker.hosts).toHaveLength(1);

    const call = yield* broker
      .invoke({ threadId: "thread-1", operation: "status" })
      .pipe(Effect.asVoid, Effect.flip, Effect.forkScoped);
    yield* Queue.take(delivered);
    yield* Fiber.interrupt(host);

    expect(yield* Fiber.join(call)).toMatchObject({ reason: "disconnected" });
    expect(yield* broker.hosts).toEqual([]);
  }),
);
