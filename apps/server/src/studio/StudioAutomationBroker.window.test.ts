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

import * as StudioAutomationBroker from "./StudioAutomationBroker.ts";

const makeBroker = StudioAutomationBroker.make.pipe(Effect.provide(NodeCrypto.layer));

const tab = (overrides: Partial<StudioTabStatus> = {}): StudioTabStatus => ({
  tabId: "studio:1",
  ownerThreadId: "thread-1",
  sharedWith: [],
  appId: "vectorcraft",
  documentPath: null,
  dirty: false,
  files: true,
  api: true,
  ...overrides,
});

const windowTab = (overrides: Partial<StudioTabStatus> = {}) =>
  tab({ tabId: "studio-window:w1", ...overrides });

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

const connectHost = Effect.fn(function* (
  broker: Broker,
  clientId: string,
  hostStatus: StudioHostStatus,
  delivered: Queue.Queue<Delivered>,
) {
  const connected = yield* Queue.unbounded<string>();
  yield* Stream.runForEach(broker.connect({ clientId }), (event: StudioAutomationStreamEvent) =>
    event.type === "connected"
      ? Queue.offer(connected, event.connectionId)
      : Queue.offer(delivered, { ...event.request, clientId, connectionId: event.connectionId }),
  ).pipe(Effect.forkScoped);
  const connectionId = yield* Queue.take(connected);
  yield* broker.report({ clientId, connectionId, status: hostStatus });
  return connectionId;
});

/** Where a call goes, answered with `result`; the error message when the broker refuses it. */
const routeOf = Effect.fn(function* (
  broker: Broker,
  delivered: Queue.Queue<Delivered>,
  input: StudioAutomationBroker.StudioAutomationInvokeInput,
) {
  const call = yield* broker.invoke(input).pipe(Effect.forkScoped);
  const request = yield* Queue.take(delivered).pipe(
    Effect.raceFirst(Fiber.join(call).pipe(Effect.as(null))),
    Effect.catch((error) => Effect.succeed({ error: error.message } as const)),
  );
  if (request === null) return "answered without a host";
  if ("error" in request) return `error: ${request.error}`;
  yield* broker.respond({
    clientId: request.clientId,
    connectionId: request.connectionId,
    requestId: request.requestId,
    ok: true,
    result: null,
  });
  yield* Fiber.join(call);
  return request.clientId;
});

const command = (threadId: string): StudioAutomationBroker.StudioAutomationInvokeInput => ({
  threadId,
  operation: "request",
  method: "engine.commands",
});

it.effect("never routes to a Studio window nobody owns", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();
    yield* connectHost(broker, "window", status({ window: true, focused: true }), delivered);

    const alone = yield* routeOf(broker, delivered, {
      threadId: "thread-1",
      operation: "open",
      appId: "vectorcraft",
    });
    expect(alone).toMatch(/^error: No main Hub window/u);
    expect(yield* routeOf(broker, delivered, command("thread-1"))).toMatch(/^error: This thread/u);

    yield* connectHost(broker, "main", status(), delivered);
    // The focused window loses an open's fallback to an unfocused main window.
    expect(
      yield* routeOf(broker, delivered, {
        threadId: "thread-1",
        operation: "open",
        appId: "vectorcraft",
      }),
    ).toBe("main");
  }),
);

it.effect("drives an owned window from its owner and sharers only", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();
    const window = yield* connectHost(
      broker,
      "window",
      status({ window: true, tabs: [windowTab({ sharedWith: ["thread-2"] })] }),
      delivered,
    );
    yield* connectHost(broker, "main", status({ focused: true }), delivered);

    expect(yield* routeOf(broker, delivered, command("thread-1"))).toBe("window");
    expect(yield* routeOf(broker, delivered, command("thread-2"))).toBe("window");
    expect(yield* routeOf(broker, delivered, command("thread-3"))).toMatch(/^error: This thread/u);

    // Stop sharing: the sharer is out at once.
    yield* broker.report({
      clientId: "window",
      connectionId: window,
      status: status({ window: true, tabs: [windowTab()] }),
    });
    expect(yield* routeOf(broker, delivered, command("thread-2"))).toMatch(/^error: This thread/u);
    expect(yield* routeOf(broker, delivered, command("thread-1"))).toBe("window");
  }),
);

it.effect("studio_open_app from an owner with no tab uses its window", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const delivered = yield* Queue.unbounded<Delivered>();
    yield* connectHost(broker, "main", status({ focused: true }), delivered);
    yield* connectHost(
      broker,
      "window",
      status({ window: true, tabs: [windowTab({ sharedWith: ["thread-2"] })] }),
      delivered,
    );

    const open = (threadId: string, extra: { appId?: "vectorcraft"; path?: string } = {}) =>
      routeOf(broker, delivered, { threadId, operation: "open", ...extra });
    expect(yield* open("thread-1", { path: "logo.svg" })).toBe("window");
    // A sharer may show or drive the window, but a new document goes to a tab of its own.
    expect(yield* open("thread-2")).toBe("window");
    expect(yield* open("thread-2", { appId: "vectorcraft" })).toBe("window");
    expect(yield* open("thread-2", { path: "logo.svg" })).toBe("main");
    expect(
      yield* routeOf(broker, delivered, {
        threadId: "thread-2",
        operation: "open",
        appId: "vectorcraft",
        path: "kick.wav",
        import: true,
      }),
    ).toBe("window");
  }),
);

const setup = Effect.fn(function* (focusedWindow: boolean) {
  const broker = yield* makeBroker;
  const delivered = yield* Queue.unbounded<Delivered>();
  const main = yield* connectHost(
    broker,
    "main",
    status({ focused: !focusedWindow, tabs: [tab()] }),
    delivered,
  );
  const window = yield* connectHost(
    broker,
    "window",
    status({ window: true, focused: focusedWindow, tabs: [windowTab()] }),
    delivered,
  );
  const report = (clientId: "main" | "window", next: StudioHostStatus) =>
    broker.report({ clientId, connectionId: clientId === "main" ? main : window, status: next });
  const route = () => routeOf(broker, delivered, command("thread-1"));
  return { report, route };
});

it.effect("a thread's tab and window: the unfocused window loses to the tab", () =>
  Effect.gen(function* () {
    const { report, route } = yield* setup(false);
    expect(yield* route()).toBe("main");
    // The tab is now the last used, so focusing the window doesn't move the agent.
    yield* report("main", status({ tabs: [tab()] }));
    yield* report("window", status({ window: true, focused: true, tabs: [windowTab()] }));
    expect(yield* route()).toBe("main");
  }),
);

it.effect("a thread's tab and window: a focused window wins, then stays the last used", () =>
  Effect.gen(function* () {
    const { report, route } = yield* setup(true);
    expect(yield* route()).toBe("window");
    yield* report("window", status({ window: true, tabs: [windowTab()] }));
    yield* report("main", status({ focused: true, tabs: [tab()] }));
    expect(yield* route()).toBe("window");
    // The window stops being used with the thread: its tab takes over.
    yield* report("window", status({ window: true }));
    expect(yield* route()).toBe("main");
  }),
);
