import { vi } from "vite-plus/test";
import { assert, it } from "@effect/vitest";
import { AuthAccessTokenType } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  EXTERNAL_BROWSER_PROTOCOL_VERSION,
  EXTERNAL_BROWSER_WS_ROUTE,
  ExternalBrowserWsClientMessage,
  type ExternalBrowserWsServerMessage,
} from "@t3tools/contracts/externalBrowser";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import { PopupRpcs, type PopupSnapshot } from "../shared/PopupRpc.ts";
import * as Background from "./Background.ts";
import * as DpopKeyStore from "./DpopKeyStore.ts";
import * as PageEngine from "./PageEngine.ts";
import * as PageEngineCdp from "./PageEngineCdp.ts";
import * as PageEngineDom from "./PageEngineDom.ts";
import { networkResourceTypes, privateNetworkRules } from "./PagePolicy.ts";
import { pageShim } from "./pageShim.ts";
import * as Storage from "./Storage.ts";
import type { HudCommand } from "./pageHud.ts";
import * as WebExtension from "./WebExtension.ts";
import * as WorkerState from "./WorkerState.ts";
import type { MessageSender } from "./WebExtension.ts";

const SERVER = "http://127.0.0.1:3773";
const REMOTE = "https://nuc.example";
const PAIRING_LINK = `${SERVER}/pair#token=pair-secret`;
const EXTENSION_ID = "fake-extension-id";

type ClientMessage = ExternalBrowserWsClientMessage;
type ServerMessage = typeof ExternalBrowserWsServerMessage.Encoded;
type Snapshot = PopupSnapshot;

const decodeClientMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(ExternalBrowserWsClientMessage),
);

class FakeWebSocket implements Socket.WebSocketLike {
  readyState = 1;
  private requestCount = 0;
  /** Every frame the browser sent, so a wait can match one that arrived before it began. */
  readonly history: Array<ClientMessage> = [];
  private readonly listeners = new Map<string, Set<(event: Socket.WebSocketEvent) => void>>();

  readonly url: URL;
  readonly sent: Queue.Queue<ClientMessage>;

  constructor(url: URL, sent: Queue.Queue<ClientMessage>) {
    this.url = url;
    this.sent = sent;
  }

  addEventListener(type: string, listener: (event: Socket.WebSocketEvent) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: Socket.WebSocketEvent) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string | Uint8Array<ArrayBuffer>) {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    const message = decodeClientMessage(text);
    this.history.push(message);
    Queue.offerUnsafe(this.sent, message);
  }

  close(code = 1000, reason?: string) {
    this.serverClose(code, reason);
  }

  nextRequestId() {
    return `request-${++this.requestCount}`;
  }

  serverSend(message: ServerMessage) {
    this.dispatch("message", { data: JSON.stringify(message) });
  }

  serverClose(code: number, reason?: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatch("close", reason === undefined ? { code } : { code, reason });
  }

  private dispatch(type: string, event: Socket.WebSocketEvent) {
    for (const listener of Array.from(this.listeners.get(type) ?? [])) listener(event);
  }
}

interface FakeTab {
  id: number;
  windowId: number;
  url: string;
  title: string;
  status: "loading" | "complete";
  active: boolean;
}

/** What happened so far, and a wait for the first of it that matches, past or to come. */
const makeLog = <A>() => {
  const seen: Array<A> = [];
  const waits = new Set<{
    readonly matches: (entry: A) => boolean;
    readonly found: Deferred.Deferred<A>;
  }>();
  return {
    add: (entry: A) => {
      seen.push(entry);
      for (const wait of Array.from(waits)) {
        if (!wait.matches(entry)) continue;
        waits.delete(wait);
        // Not within the call that is being logged, which has yet to return.
        queueMicrotask(() => Deferred.doneUnsafe(wait.found, Effect.succeed(entry)));
      }
    },
    first: (matches: (entry: A) => boolean) =>
      Effect.suspend(() => {
        const known = seen.findIndex(matches);
        if (known !== -1) return Effect.succeed(seen[known]!);
        const found = Deferred.makeUnsafe<A>();
        waits.add({ matches, found });
        return Deferred.await(found);
      }),
  };
};

const makeEvent = <Args extends ReadonlyArray<unknown>>() => {
  const listeners = new Set<(...args: Args) => void>();
  const counts = makeLog<number>();
  return {
    addListener: (listener: (...args: Args) => void) => {
      listeners.add(listener);
      counts.add(listeners.size);
    },
    /** Waits until this many listen: the worker starts listening from fibers of its own. */
    listening: (count: number) => counts.first((size) => size >= count),
    removeListener: (listener: (...args: Args) => void) => void listeners.delete(listener),
    hasListener: (listener: (...args: Args) => void) => listeners.has(listener),
    fire: (...args: Args) => {
      for (const listener of Array.from(listeners)) listener(...args);
    },
  };
};

const notFaked = (api: string) => () => Promise.reject(new Error(`${api} is not faked`));

const makeFakeBrowser = () => {
  const tabs = new Map<number, FakeTab>();
  /** Origins whose pages are T3 Code apps that offer to pair. */
  const apps = new Set<string>();
  /** What the worker drew of its badge, by the browser's tab id. */
  const hud: Array<{ readonly tabId: number; readonly command: HudCommand }> = [];
  let nextTabId = 100;
  const onUpdated = makeEvent<[number, { status?: string; url?: string }, FakeTab]>();
  const onRemoved = makeEvent<[number, { windowId: number; isWindowClosing: boolean }]>();
  let reloads = 0;

  // A load finishes at once: the returned tab already reads "complete", and the event follows
  // in a microtask, as Chrome reports it after the call that started it.
  const load = (tab: FakeTab, url: string) => {
    tab.url = url;
    tab.title = `Page at ${url}`;
    tab.status = "complete";
    queueMicrotask(() => onUpdated.fire(tab.id, { status: "complete", url }, { ...tab }));
  };

  const getTab = (tabId: number) => {
    const tab = tabs.get(tabId);
    return tab === undefined
      ? Promise.reject(new Error(`No tab with id: ${tabId}.`))
      : Promise.resolve({ ...tab });
  };

  const api = {
    tabs: {
      create: (props: { url?: string; active?: boolean; windowId?: number }) => {
        const tab: FakeTab = {
          id: nextTabId++,
          windowId: props.windowId ?? 1,
          url: "about:blank",
          title: "",
          status: "complete",
          active: props.active ?? true,
        };
        tabs.set(tab.id, tab);
        if (props.url !== undefined) load(tab, props.url);
        return Promise.resolve({ ...tab });
      },
      update: (tabId: number, props: { url?: string; active?: boolean }) => {
        const tab = tabs.get(tabId);
        if (tab === undefined) return Promise.reject(new Error(`No tab with id: ${tabId}.`));
        if (props.active !== undefined) tab.active = props.active;
        if (props.url !== undefined) load(tab, props.url);
        return Promise.resolve({ ...tab });
      },
      get: getTab,
      query: (_query: object) => Promise.resolve([...tabs.values()].map((tab) => ({ ...tab }))),
      remove: (tabId: number) => {
        const tab = tabs.get(tabId);
        tabs.delete(tabId);
        if (tab !== undefined) {
          onRemoved.fire(tabId, { windowId: tab.windowId, isWindowClosing: false });
        }
        return Promise.resolve();
      },
      onUpdated,
      onRemoved,
      onActivated: makeEvent<[{ tabId: number; windowId: number }]>(),
    },
    windows: {
      update: (windowId: number, _props: { focused?: boolean }) =>
        Promise.resolve({ id: windowId, focused: true }),
    },
    runtime: {
      id: EXTENSION_ID,
      getURL: (path: string) => `chrome-extension://${EXTENSION_ID}/${path.replace(/^\//, "")}`,
      getManifest: () => ({ name: "T3 Code", version: "0.1.0", manifest_version: 3 }),
      getPlatformInfo: () => Promise.resolve({ os: "linux", arch: "x86-64" }),
      reload: () => void reloads++,
      onConnect: makeEvent<[unknown]>(),
      onMessage: makeEvent<[unknown, MessageSender]>(),
      onInstalled: makeEvent<[unknown]>(),
      onStartup: makeEvent<[]>(),
    },
    scripting: {
      executeScript: (injection: {
        readonly target: { readonly tabId: number };
        readonly args: ReadonlyArray<unknown>;
        readonly func?: { readonly name: string };
      }): Promise<Array<{ readonly result: unknown }>> => {
        const { origin } = new URL(tabs.get(injection.target.tabId)?.url ?? "about:blank");
        if (injection.func?.name === "waitForPairingBridge") {
          return Promise.resolve([{ result: apps.has(origin) }]);
        }
        if (injection.func?.name === "readPairingLinkInPage") {
          return Promise.resolve([{ result: `${origin}/pair#token=from-page` }]);
        }
        // The badge is the only injection that takes arguments; page probes are not drawn.
        if (injection.args[0] !== undefined) {
          hud.push({ tabId: injection.target.tabId, command: injection.args[0] as HudCommand });
        }
        return Promise.resolve([]);
      },
    },
    debugger: {
      attach: notFaked("debugger.attach"),
      detach: notFaked("debugger.detach"),
      sendCommand: notFaked("debugger.sendCommand"),
      onEvent: makeEvent<[unknown, string, unknown]>(),
      onDetach: makeEvent<[unknown, string]>(),
    },
    declarativeNetRequest: {
      updateSessionRules: (_options: object) => Promise.resolve(),
      getSessionRules: () => Promise.resolve([]),
    },
    management: { getSelf: () => Promise.resolve({ installType: "development" }) },
  };

  return {
    api,
    apps,
    hud,
    tabs: () => [...tabs.values()].map((tab) => ({ ...tab })),
    reloads: () => reloads,
  };
};

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const bodyText = (body: { readonly _tag: string }): string => {
  if (body._tag === "Uint8Array") {
    return new TextDecoder().decode((body as unknown as { readonly body: Uint8Array }).body);
  }
  if (body._tag === "Raw") return String((body as unknown as { readonly body: unknown }).body);
  return "";
};

/** The exchange of the one-time token `slow`: when it was asked for, and leave to answer. */
interface SlowExchange {
  readonly asked: Deferred.Deferred<void>;
  readonly answer: Deferred.Deferred<void>;
}

const makeFakeEnvironmentHttp = (requests: Array<RecordedRequest>, slow: SlowExchange) =>
  HttpClient.make((request, url) => {
    requests.push({
      method: request.method,
      path: url.pathname,
      headers: request.headers,
      body: bodyText(request.body),
    });
    const respond = (body: unknown, status = 200) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status })));
    if (bodyText(request.body).includes("junk")) {
      return respond(
        {
          _tag: "EnvironmentAuthInvalidError",
          code: "auth_invalid",
          reason: "invalid_credential",
          traceId: "trace-1",
        },
        401,
      );
    }
    switch (url.pathname) {
      case "/.well-known/t3/environment":
        return respond({
          environmentId: url.origin === REMOTE ? "env-remote" : "env-work",
          label: "Work laptop",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.1",
          capabilities: { repositoryIdentity: false, accessTokenRenewal: true },
        });
      case "/oauth/token":
        return Effect.andThen(
          bodyText(request.body).includes("slow")
            ? Effect.andThen(Deferred.succeed(slow.asked, undefined), Deferred.await(slow.answer))
            : Effect.void,
          respond({
            access_token: "access-1",
            issued_token_type: AuthAccessTokenType,
            token_type: "DPoP",
            expires_in: 3600,
            scope: "browser-host:serve",
          }),
        );
      case "/api/auth/websocket-ticket/browser-host":
        return respond({ ticket: "ws-ticket-1", expiresAt: "2026-12-11T13:00:00.000Z" });
      default:
        return respond({ error: "not_found" }, 404);
    }
  });

/** One of the extension's storage areas, and what was written to it. */
const makeStorageArea = () => {
  const items: Record<string, unknown> = {};
  const writes = makeLog<{ readonly key: string; readonly value: string }>();
  const area: Storage.StorageArea = {
    get: (key) => Promise.resolve(key === null ? { ...items } : { [key]: items[key] }),
    set: (added) => {
      Object.assign(items, added);
      for (const [key, value] of Object.entries(added)) writes.add({ key, value: String(value) });
      return Promise.resolve();
    },
    remove: (keys) => {
      for (const key of [keys].flat()) delete items[key];
      return Promise.resolve();
    },
    clear: () => {
      for (const key of Object.keys(items)) delete items[key];
      return Promise.resolve();
    },
  };
  return { area, written: writes.first };
};

/** What the extension stored, which a worker started later reads back. */
const makeStorage = Effect.gen(function* () {
  const local = makeStorageArea();
  const session = makeStorageArea();
  const context = yield* Layer.build(
    Layer.mergeAll(
      Storage.layer(local.area),
      Storage.layerSession(session.area),
      DpopKeyStore.layerMemory,
    ),
  );
  return { layer: Layer.succeedContext(context), local, session };
});

/** The worker's own spans, each logged with its attributes once it ends. */
const makeSpanLog = () => {
  const ended = makeLog<Tracer.NativeSpan>();
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        ended.add(span);
      };
      return span;
    },
  });
  return { tracer, ended: ended.first };
};

const startWorkerOn = Effect.fnUntraced(function* (storage: Effect.Success<typeof makeStorage>) {
  const browser = makeFakeBrowser();
  const requests: Array<RecordedRequest> = [];
  const slow: SlowExchange = {
    asked: yield* Deferred.make<void>(),
    answer: yield* Deferred.make<void>(),
  };
  const spans = makeSpanLog();
  const sockets = yield* Queue.unbounded<FakeWebSocket>();
  // Every socket's frames land here; a test only reads them while one socket is open.
  const sent = yield* Queue.unbounded<ClientMessage>();
  const dials: Array<FakeWebSocket> = [];
  const webSocketConstructor = Layer.succeed(Socket.WebSocketConstructor)((url) => {
    const socket = new FakeWebSocket(new URL(url), sent);
    dials.push(socket);
    Queue.offerUnsafe(sockets, socket);
    return socket;
  });
  const context = yield* Layer.build(
    Background.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(WebExtension.WebExtension)(browser.api),
          Layer.succeed(WebExtension.PageMessages)(browser.api.runtime.onMessage),
          Layer.succeed(WebExtension.TabUpdates)(browser.api.tabs.onUpdated),
          storage.layer,
          Layer.succeed(Tracer.Tracer)(spans.tracer),
          Layer.succeed(HttpClient.HttpClient)(makeFakeEnvironmentHttp(requests, slow)),
          webSocketConstructor,
        ),
      ),
    ),
  );
  const popup = yield* RpcTest.makeClient(PopupRpcs).pipe(Effect.provideContext(context));
  // One listener for the agents' tabs, one for pages that pair.
  yield* browser.api.tabs.onUpdated.listening(2);
  return { browser, requests, slow, spans, sockets, dials, popup };
});

const startWorker = Effect.flatMap(makeStorage, startWorkerOn);

type Worker = Effect.Success<typeof startWorker>;

const nextMessage = <T extends ClientMessage["type"]>(
  socket: FakeWebSocket,
  type: T,
  matches: (message: Extract<ClientMessage, { readonly type: T }>) => boolean = () => true,
) =>
  Effect.gen(function* () {
    const isMatch = (
      message: ClientMessage,
    ): message is Extract<ClientMessage, { readonly type: T }> =>
      message.type === type && matches(message as Extract<ClientMessage, { readonly type: T }>);
    const seen = socket.history.find(isMatch);
    if (seen !== undefined) return seen;
    for (;;) {
      const message = yield* Queue.take(socket.sent);
      if (isMatch(message)) return message;
    }
  });

const responseTo = (socket: FakeWebSocket, requestId: string) =>
  nextMessage(socket, "response", (message) => message.requestId === requestId);

const snapshotWhere = (worker: Worker, matches: (snapshot: Snapshot) => boolean) =>
  worker.popup
    .Snapshot({})
    .pipe(Stream.filter(matches), Stream.runHead, Effect.map(Option.getOrThrow));

const connectionOf = (snapshot: Snapshot) => snapshot.environments[0]?.connection;

/** Pairs through the popup and answers the browser's `hello` the way the gateway does. */
const pairAndConnect = (worker: Worker) =>
  Effect.gen(function* () {
    yield* worker.popup.PairFromLink({ link: PAIRING_LINK });
    const socket = yield* Queue.take(worker.sockets);
    const hello = yield* nextMessage(socket, "hello");
    socket.serverSend({
      type: "welcome",
      protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
      environmentId: "env-work",
      sessionId: "session-1",
    });
    yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "connected");
    return { socket, hello };
  });

const request = (
  socket: FakeWebSocket,
  fields: {
    readonly threadId: string;
    readonly operation: "open" | "navigate" | "close" | "handoff" | "evaluate" | "status";
    readonly input: unknown;
    readonly tabId?: string;
    readonly autoAllowOrigins?: boolean;
  },
) => {
  const requestId = socket.nextRequestId();
  socket.serverSend({
    type: "request",
    request: { requestId, timeoutMs: 15_000, autoAllowOrigins: true, ...fields },
  });
  return requestId;
};

const openTab = (socket: FakeWebSocket, threadId: string, url: string) =>
  Effect.gen(function* () {
    const response = yield* responseTo(
      socket,
      request(socket, { threadId, operation: "open", input: { url } }),
    );
    assert.isTrue(response.ok, JSON.stringify(response.error));
    const tabId = (response.result as { readonly tabId: string }).tabId;
    assert.isTrue(tabId.startsWith("ext:"), `tab id ${tabId}`);
    return tabId;
  });

it.effect("pairs, says hello, and opens and navigates the agent's own tab", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket, hello } = yield* pairAndConnect(worker);

    const tokenRequest = worker.requests.find((r) => r.path === "/oauth/token");
    assert.isDefined(tokenRequest?.headers["dpop"]);
    assert.match(tokenRequest?.body ?? "", /browser-host(:|%3A)serve/);
    assert.strictEqual(socket.url.protocol, "ws:");
    assert.strictEqual(socket.url.pathname, EXTERNAL_BROWSER_WS_ROUTE);
    assert.strictEqual(socket.url.searchParams.get("wsTicket"), "ws-ticket-1");
    assert.isNotNull(socket.url.searchParams.get("dpop"));
    assert.strictEqual(hello.protocolVersion, EXTERNAL_BROWSER_PROTOCOL_VERSION);
    assert.includeMembers([...hello.supportedOperations], ["open", "navigate"]);

    const tabId = yield* openTab(socket, "thread-a", "https://example.com/");
    const state = yield* nextMessage(socket, "state", (message) =>
      message.tabs.some((tab) => tab.tabId === tabId),
    );
    assert.strictEqual(state.tabs.find((tab) => tab.tabId === tabId)?.threadId, "thread-a");

    const navigated = yield* responseTo(
      socket,
      request(socket, {
        threadId: "thread-a",
        tabId,
        operation: "navigate",
        input: { url: "https://example.com/pricing" },
      }),
    );
    assert.isTrue(navigated.ok, JSON.stringify(navigated.error));
    assert.deepStrictEqual(
      worker.browser.tabs().map((tab) => tab.url),
      ["https://example.com/pricing"],
    );
  }),
);

it.effect("refuses another thread's tab and pages no agent may open", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    const tabId = yield* openTab(socket, "thread-a", "https://example.com/");

    const otherThread = yield* responseTo(
      socket,
      request(socket, {
        threadId: "thread-b",
        tabId,
        operation: "navigate",
        input: { url: "https://evil.example/" },
      }),
    );
    assert.isFalse(otherThread.ok);
    assert.isDefined(otherThread.error);

    for (const url of [
      // The paired T3 Code, by every name that leads to it.
      SERVER,
      "http://localhost.:3773/",
      "http://app.localhost:3773/",
      "http://[::1]:3773/",
      "http://[::ffff:127.0.0.1]:3773/",
      "http://0.0.0.0:3773/",
      "http://192.168.1.5:3773/",
      "chrome://settings",
      "file:///etc/passwd",
      `chrome-extension://${EXTENSION_ID}/popup.html`,
    ]) {
      const opened = yield* responseTo(
        socket,
        request(socket, { threadId: "thread-a", operation: "open", input: { url } }),
      );
      assert.isFalse(opened.ok, `open ${url}`);
      const navigated = yield* responseTo(
        socket,
        request(socket, { threadId: "thread-a", tabId, operation: "navigate", input: { url } }),
      );
      assert.isFalse(navigated.ok, `navigate to ${url}`);
    }

    assert.deepStrictEqual(
      worker.browser.tabs().map((tab) => tab.url),
      ["https://example.com/"],
    );

    // Nor act on it once a page led there by itself.
    const [tab] = worker.browser.tabs();
    yield* Effect.promise(() =>
      worker.browser.api.tabs.update(tab?.id ?? 0, { url: "http://app.localhost:3773/" }),
    );
    const acted = yield* responseTo(
      socket,
      request(socket, {
        threadId: "thread-a",
        tabId,
        operation: "evaluate",
        input: { expression: "1" },
      }),
    );
    assert.include(acted.error?.message, "may not open T3 Code");
  }),
);

it.effect("a tab the user takes back while a request waits is left alone", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    const threadId = "thread-a";

    // Two tabs of one thread wait for the same answer about a site, and one is taken back.
    const kept = yield* openTab(socket, threadId, "https://example.com/");
    const reopened = yield* responseTo(
      socket,
      request(socket, {
        threadId,
        operation: "open",
        input: { url: "https://example.com/form", reuseExistingTab: false },
      }),
    );
    const taken = (reopened.result as { readonly tabId: string }).tabId;
    yield* Effect.promise(() =>
      worker.browser.api.tabs.update(worker.browser.tabs()[1]?.id ?? 0, {
        url: "https://other.example/form",
      }),
    );
    const autoAllowOrigins = false;
    const navigating = request(socket, {
      threadId,
      tabId: kept,
      operation: "navigate",
      input: { url: "https://other.example/" },
      autoAllowOrigins,
    });
    const asked = yield* nextMessage(socket, "state", (message) =>
      message.pendingApprovals.some((approval) => approval.origin === "https://other.example"),
    );
    const evaluating = request(socket, {
      threadId,
      tabId: taken,
      operation: "evaluate",
      input: { expression: "document.forms[0].submit()" },
      autoAllowOrigins,
    });
    // The popup's calls are handled in order, so the request waits by the time this returns.
    yield* worker.popup.FocusAgentTab({ tabId: "ext:none" });
    yield* worker.popup.TakeBackAgentTab({ tabId: taken });
    socket.serverSend({
      type: "originDecision",
      approvalId: asked.pendingApprovals[0]?.approvalId ?? "",
      decision: "allow-thread",
    });
    assert.include((yield* responseTo(socket, evaluating)).error?.message, "took this tab back");
    assert.isTrue((yield* responseTo(socket, navigating)).ok);

    // Taken back while the browser is asked where the tab is, it raises no question of its own.
    const next = yield* responseTo(
      socket,
      request(socket, {
        threadId,
        operation: "open",
        input: { url: "https://example.com/next", reuseExistingTab: false },
      }),
    );
    const looked = (next.result as { readonly tabId: string }).tabId;
    yield* Effect.promise(() =>
      worker.browser.api.tabs.update(worker.browser.tabs()[2]?.id ?? 0, {
        url: "https://third.example/",
      }),
    );
    const answerNow = worker.browser.api.tabs.get;
    const asking = yield* Deferred.make<void>();
    let letAnswer = () => {};
    const held = new Promise<void>((resolve) => {
      letAnswer = resolve;
    });
    worker.browser.api.tabs.get = (id) => {
      Deferred.doneUnsafe(asking, Effect.void);
      return held.then(() => answerNow(id));
    };
    const looking = request(socket, {
      threadId,
      tabId: looked,
      operation: "evaluate",
      input: { expression: "1" },
      autoAllowOrigins,
    });
    yield* Deferred.await(asking);
    yield* worker.popup.TakeBackAgentTab({ tabId: looked });
    worker.browser.api.tabs.get = answerNow;
    letAnswer();
    assert.include((yield* responseTo(socket, looking)).error?.message, "took this tab back");
    assert.deepStrictEqual((yield* now(worker)).environments[0]?.pendingApprovals, []);

    // A new tab is taken back before its first page is asked for.
    const { tabs } = worker.browser.api;
    const get = tabs.get;
    tabs.get = (id) => get(id).then((tab) => ({ ...tab, status: "loading" as const }));
    const opening = request(socket, {
      threadId: "thread-b",
      operation: "open",
      input: { url: "https://example.com/late" },
    });
    const listed = yield* nextMessage(socket, "state", (message) =>
      message.tabs.some((tab) => tab.threadId === "thread-b"),
    );
    const fresh = listed.tabs.find((tab) => tab.threadId === "thread-b")?.tabId ?? "";
    yield* worker.popup.TakeBackAgentTab({ tabId: fresh });
    tabs.get = get;
    yield* TestClock.adjust("2 seconds");
    assert.include((yield* responseTo(socket, opening)).error?.message, "took this tab back");
    assert.strictEqual(worker.browser.tabs().at(-1)?.url, "about:blank");
  }),
);

it.effect("only the tab's own badge takes it back, and the agent is told why it is gone", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    const tabId = yield* openTab(socket, "thread-a", "https://example.com/");
    const [tab] = worker.browser.tabs();
    const shown = worker.browser.hud.findLast((drawn) => drawn.command.kind === "show");
    assert.strictEqual(shown?.tabId, tab?.id);
    const nonce = shown?.command.kind === "show" ? shown.command.nonce : "";
    const takeBack = (sender: MessageSender, sent = nonce) =>
      worker.browser.api.runtime.onMessage.fire(
        { type: "t3-agent-hud:take-back", nonce: sent },
        sender,
      );
    const navigate = (url: string) =>
      responseTo(
        socket,
        request(socket, { threadId: "thread-a", tabId, operation: "navigate", input: { url } }),
      );

    // Another tab's script, another extension, and a guess at the nonce.
    takeBack({ id: EXTENSION_ID, tab: { id: 7 } });
    takeBack({ id: "another-extension", ...(tab === undefined ? {} : { tab }) });
    takeBack({ id: EXTENSION_ID, ...(tab === undefined ? {} : { tab }) }, "guess");
    assert.isTrue((yield* navigate("https://example.com/pricing")).ok);

    takeBack({ id: EXTENSION_ID, ...(tab === undefined ? {} : { tab }) });
    yield* snapshotWhere(worker, (snapshot) => snapshot.environments[0]?.tabs.length === 0);
    const refused = yield* navigate("https://example.com/");
    assert.include(refused.error?.message, "The user took this tab back.");
    // The tab stays open as the user's own, where it was, without the badge.
    assert.deepStrictEqual(
      worker.browser.tabs().map((open) => open.url),
      ["https://example.com/pricing"],
    );
    assert.strictEqual(worker.browser.hud.at(-1)?.command.kind, "remove");
  }),
);

it.effect("a handoff keeps the agent out of the tab until the tab's own badge hands it back", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    const tabId = yield* openTab(socket, "thread-a", "https://example.com/login");
    const [tab] = worker.browser.tabs();
    const handoff = () =>
      request(socket, {
        threadId: "thread-a",
        tabId,
        operation: "handoff",
        input: { reason: "Sign in to Example." },
      });
    const navigate = () =>
      responseTo(
        socket,
        request(socket, {
          threadId: "thread-a",
          tabId,
          operation: "navigate",
          input: { url: "https://example.com/account" },
        }),
      );
    const handBack = (nonce: string) =>
      worker.browser.api.runtime.onMessage.fire(
        { type: "t3-agent-hud:hand-back", nonce },
        { id: EXTENSION_ID, ...(tab === undefined ? {} : { tab }) },
      );

    // Still running when the user gets the tab: it waits for their answer about a new site.
    const running = request(socket, {
      threadId: "thread-a",
      tabId,
      operation: "navigate",
      input: { url: "https://other.example/" },
      autoAllowOrigins: false,
    });
    yield* nextMessage(socket, "state", (message) => message.pendingApprovals.length === 1);

    const first = handoff();
    const waiting = yield* nextMessage(socket, "state", (message) =>
      message.tabs.some((known) => known.controller === "you"),
    );
    assert.strictEqual(waiting.tabs[0]?.handoffReason, "Sign in to Example.");
    const shown = worker.browser.hud.findLast((drawn) => drawn.command.kind === "show");
    assert.strictEqual(shown?.command.kind === "show" && shown.command.state.owner, "you");
    assert.include((yield* responseTo(socket, running)).error?.message, "The user has this tab");
    assert.include((yield* navigate()).error?.message, "The user has this tab");
    const close = request(socket, { threadId: "thread-a", tabId, operation: "close", input: {} });
    assert.include((yield* responseTo(socket, close)).error?.message, "The user has this tab");
    assert.lengthOf(worker.browser.tabs(), 1);
    // What the page asks them meanwhile is theirs to read.
    const pageDialog = (event: "Opening" | "Closed", params: object) =>
      worker.browser.api.debugger?.onEvent.fire(
        { tabId: tab?.id },
        `Page.javascriptDialog${event}`,
        params,
      );
    // With a dialog open the worker keeps the debugger attached, so it asks for that once it
    // has taken the dialog in.
    const taken = yield* Deferred.make<void>();
    const { debugger: debuggerApi } = worker.browser.api;
    const attach = debuggerApi.attach;
    debuggerApi.attach = () => {
      Deferred.doneUnsafe(taken, Effect.void);
      return attach();
    };
    pageDialog("Opening", { type: "prompt", message: "Your code?", defaultPrompt: "123456" });
    yield* Deferred.await(taken);
    const status = request(socket, { threadId: "thread-a", tabId, operation: "status", input: {} });
    assert.deepInclude((yield* responseTo(socket, status)).result, {
      url: null,
      title: null,
      dialog: null,
    });
    pageDialog("Closed", {});

    // The request answers before it would time out, and the tab stays the user's.
    yield* TestClock.adjust("12 seconds");
    assert.deepInclude((yield* responseTo(socket, first)).result, { resumed: false, url: null });
    handBack("guess");
    assert.isFalse((yield* navigate()).ok);

    const second = handoff();
    handBack(shown?.command.kind === "show" ? shown.command.nonce : "");
    assert.deepInclude((yield* responseTo(socket, second)).result, {
      resumed: true,
      url: "https://example.com/login",
    });
    assert.isTrue((yield* navigate()).ok);
  }),
);

it.effect("a tab the user hands over goes to the first thread that names it, and stays open", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    const environmentId = EnvironmentId.make("env-work");
    yield* Effect.promise(() =>
      worker.browser.api.tabs.create({ url: "https://shop.example/cart" }),
    );
    yield* snapshotWhere(worker, (snapshot) => snapshot.environments[0]?.canHandOver === true);

    yield* worker.popup.HandOverActiveTab({ environmentId });
    const offered = yield* nextMessage(socket, "state", (message) =>
      message.tabs.some((tab) => tab.handedOver),
    );
    const tabId = offered.tabs[0]?.tabId ?? "";
    assert.isNull(offered.tabs[0]?.threadId);
    // An agent's tab is not the user's to hand over again.
    yield* Effect.flip(worker.popup.HandOverActiveTab({ environmentId }));

    const navigate = (threadId: string) =>
      responseTo(
        socket,
        request(socket, {
          threadId,
          tabId,
          operation: "navigate",
          input: { url: "https://shop.example/checkout" },
          autoAllowOrigins: false,
        }),
      );
    // The site the user shared needs no answer from them; the tab is then that thread's alone.
    const taken = yield* navigate("thread-a");
    assert.isTrue(taken.ok, JSON.stringify(taken.error));
    assert.isFalse((yield* navigate("thread-b")).ok);

    const closed = yield* responseTo(
      socket,
      request(socket, { threadId: "thread-a", tabId, operation: "close", input: {} }),
    );
    assert.isTrue(closed.ok, JSON.stringify(closed.error));
    yield* snapshotWhere(worker, (snapshot) => snapshot.environments[0]?.tabs.length === 0);
    assert.deepStrictEqual(
      worker.browser.tabs().map((tab) => tab.url),
      ["https://shop.example/checkout"],
    );
  }),
);

it.effect("holds a new site until the user answers, then goes or refuses", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);

    const openId = request(socket, {
      threadId: "thread-a",
      operation: "open",
      input: { url: "https://example.com/" },
      autoAllowOrigins: false,
    });
    const asked = yield* nextMessage(socket, "state", (message) =>
      message.pendingApprovals.some((approval) => approval.origin === "https://example.com"),
    );
    const approval = asked.pendingApprovals.find((a) => a.origin === "https://example.com");
    assert.strictEqual(approval?.threadId, "thread-a");
    assert.isFalse(worker.browser.tabs().some((tab) => tab.url === "https://example.com/"));

    socket.serverSend({
      type: "originDecision",
      approvalId: approval?.approvalId ?? "",
      decision: "allow-thread",
    });
    const opened = yield* responseTo(socket, openId);
    assert.isTrue(opened.ok, JSON.stringify(opened.error));
    const tabId = (opened.result as { readonly tabId: string }).tabId;

    const navigateId = request(socket, {
      threadId: "thread-a",
      tabId,
      operation: "navigate",
      input: { url: "https://other.example/" },
      autoAllowOrigins: false,
    });
    const askedAgain = yield* nextMessage(socket, "state", (message) =>
      message.pendingApprovals.some((a) => a.origin === "https://other.example"),
    );
    const second = askedAgain.pendingApprovals.find((a) => a.origin === "https://other.example");
    socket.serverSend({
      type: "originDecision",
      approvalId: second?.approvalId ?? "",
      decision: "deny",
    });
    const refused = yield* responseTo(socket, navigateId);
    assert.isFalse(refused.ok);
    assert.deepStrictEqual(
      worker.browser.tabs().map((tab) => tab.url),
      ["https://example.com/"],
    );
  }),
);

it.effect("an answer about a site counts for the next request when none waited for it", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    /** Asks for a page and answers only once the request has given up. */
    const openThenAnswer = (origin: string, decision: "allow-thread" | "deny") =>
      Effect.gen(function* () {
        const open = () =>
          request(socket, {
            threadId: "thread-a",
            operation: "open",
            input: { url: `${origin}/` },
            autoAllowOrigins: false,
          });
        const first = open();
        const asked = yield* nextMessage(socket, "state", (message) =>
          message.pendingApprovals.some((approval) => approval.origin === origin),
        );
        yield* TestClock.adjust("12 seconds");
        const unanswered = yield* responseTo(socket, first);
        assert.include(unanswered.error?.message, `Still waiting for the user to allow ${origin}`);
        socket.serverSend({
          type: "originDecision",
          approvalId: asked.pendingApprovals.find((a) => a.origin === origin)?.approvalId ?? "",
          decision,
        });
        return yield* responseTo(socket, open());
      });

    const refused = yield* openThenAnswer("https://refused.example", "deny");
    assert.include(refused.error?.message, "The user did not allow https://refused.example");
    assert.deepStrictEqual(worker.browser.tabs(), []);
    assert.isTrue((yield* openThenAnswer("https://example.com", "allow-thread")).ok);
  }),
);

it.effect("turning the local network off closes a tab that was still opening", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    const { tabs } = worker.browser.api;
    const create = tabs.create;
    const creating = yield* Deferred.make<void>();
    let letCreate = () => {};
    const held = new Promise<void>((resolve) => {
      letCreate = resolve;
    });
    let created = Promise.resolve<unknown>(undefined);
    tabs.create = (props) => {
      const made = held.then(() => create(props));
      created = made;
      // Last: completing it runs this test on, inside this call.
      Deferred.doneUnsafe(creating, Effect.void);
      return made;
    };

    request(socket, { threadId: "thread-a", operation: "open", input: { url: "about:blank" } });
    yield* Deferred.await(creating);
    const turnedOff = yield* worker.popup
      .SetLocalNetwork({ environmentId: EnvironmentId.make("env-work"), allowed: false })
      .pipe(Effect.forkChild({ startImmediately: true }));
    // The popup's calls are handled in order, so the switch is being turned by now.
    yield* worker.popup.FocusAgentTab({ tabId: "ext:none" });
    letCreate();
    yield* Fiber.join(turnedOff);
    yield* Effect.promise(() => created);

    // Opened while the environment could reach this network, so it has no rules to keep.
    assert.deepStrictEqual(worker.browser.tabs(), []);

    // What the user changes while the environment pairs again stays as they left it.
    const environmentId = EnvironmentId.make("env-work");
    const again = yield* worker.popup
      .PairFromLink({ link: `${SERVER}/pair#token=slow` })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(worker.slow.asked);
    yield* worker.popup.SetLocalNetwork({ environmentId, allowed: true });
    yield* worker.popup.SetEnvironmentEnabled({ environmentId, enabled: false });
    yield* Deferred.succeed(worker.slow.answer, undefined);
    yield* Fiber.join(again);
    const { environments } = yield* now(worker);
    assert.deepInclude(environments[0], { localNetwork: true, enabled: false });
  }),
);

it.effect("a revoked session shows as revoked and stops dialing", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);

    socket.serverClose(4401, "session revoked");
    yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "revoked");

    // Long past any reconnect backoff.
    yield* TestClock.adjust("1 hour");
    assert.strictEqual(worker.dials.length, 1);
    const after = yield* snapshotWhere(worker, () => true);
    assert.strictEqual(connectionOf(after), "revoked");
  }),
);

it.effect("reloads once for each newer build its local environment keeps", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    yield* pairAndConnect(worker);
    /** Drops the socket, and welcomes the redial with the build the environment keeps. */
    const reconnect = (extensionVersion: string) =>
      Effect.gen(function* () {
        worker.dials.at(-1)?.serverClose(1001);
        yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "offline");
        yield* TestClock.adjust("1 second");
        const socket = yield* Queue.take(worker.sockets);
        yield* nextMessage(socket, "hello");
        socket.serverSend({
          type: "welcome",
          protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
          environmentId: "env-work",
          sessionId: "session-1",
          extensionVersion,
        });
        // Frames are handled in order, so the pong follows the welcome's handling.
        socket.serverSend({ type: "ping" });
        yield* nextMessage(socket, "pong");
        return worker.browser.reloads();
      });

    assert.strictEqual(worker.browser.reloads(), 0);
    assert.strictEqual(yield* reconnect("0.2.0"), 1);
    // The reload left it at 0.1.0, so the browser loads some other folder: no second try.
    assert.strictEqual(yield* reconnect("0.2.0"), 1);
    assert.strictEqual(yield* reconnect("0.3.0-nightly.1"), 2);
    // Another environment that keeps an older build does not take a turn.
    assert.strictEqual(yield* reconnect("0.2.0"), 2);
  }),
);

it.effect("an address that claims a paired environment's name does not take its place", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    yield* pairAndConnect(worker);

    // The fake answers as "env-work" whatever address asks, as a look-alike server would.
    const refused = yield* Effect.flip(
      worker.popup.PairFromLink({ link: "https://look-alike.example/pair#token=other" }),
    );
    assert.include(refused.message, "http://127.0.0.1:3773");
    // No credential went to it, and the environment the user paired is still connected.
    assert.lengthOf(
      worker.requests.filter((sent) => sent.path === "/oauth/token"),
      1,
    );
    assert.strictEqual(worker.dials.length, 1);
    const after = yield* snapshotWhere(worker, () => true);
    assert.deepStrictEqual(
      after.environments.map((paired) => paired.connection),
      ["connected"],
    );
  }),
);

it("blocks an agent tab's own navigation to the local network, not only what its page loads", () => {
  // A rule that names no resource types leaves out `main_frame`. The browser's own list is
  // what the worker passes, and a browser that gives none falls back to the kinds all know.
  const { declarativeNetRequest } = makeFakeBrowser().api;
  for (const netRequest of [
    declarativeNetRequest,
    {
      ...declarativeNetRequest,
      ResourceType: { MAIN_FRAME: "main_frame", SUB_FRAME: "sub_frame" },
    },
  ]) {
    for (const rule of privateNetworkRules([7], networkResourceTypes(netRequest))) {
      assert.includeMembers([...(rule.condition.resourceTypes ?? [])], ["main_frame", "sub_frame"]);
    }
  }
});

it("a script run without the debugger answers its last statement's value, and runs once", async () => {
  vi.stubGlobal("location", { origin: "https://example.com" });
  try {
    const run = (script: string) =>
      PageEngineDom.evaluateInPage(script, "https://example.com", true);
    assert.deepStrictEqual(await run("const a = 1;\nconst b = 2;\na + b"), { ok: true, value: 3 });
    assert.deepStrictEqual(await run("await Promise.resolve(4)"), { ok: true, value: 4 });
    assert.deepStrictEqual(await run("return 5;"), { ok: true, value: 5 });
    // Told not to wait, it does not, in whichever form the script runs.
    for (const pending of ["new Promise(() => {})", "return new Promise(() => {})"]) {
      assert.deepStrictEqual(
        await PageEngineDom.evaluateInPage(pending, "https://example.com", false),
        { ok: true, value: {} },
      );
    }
    // A script that throws a SyntaxError of its own is not run again in another form.
    const runs = await run(
      "globalThis.__t3Runs = (globalThis.__t3Runs ?? 0) + 1;\nJSON.parse('{')",
    );
    assert.isFalse(runs.ok);
    assert.strictEqual((globalThis as { __t3Runs?: number }).__t3Runs, 1);
    assert.deepStrictEqual(await PageEngineDom.evaluateInPage("1", "https://other.example", true), {
      ok: false,
      moved: true,
    });
  } finally {
    delete (globalThis as { __t3Runs?: number }).__t3Runs;
    vi.unstubAllGlobals();
  }
});

it.effect(
  "an agent reads only what documents of its own site logged and loaded, on its own time",
  () =>
    Effect.gen(function* () {
      const onEvent = makeEvent<[unknown, string, unknown]>();
      const tabId = 100;
      const [app, login] = ["https://app.example", "https://login.example"];
      const attached = makeLog<number | undefined>();
      const services = yield* Layer.build(
        PageEngineCdp.layer.pipe(
          Layer.provide(
            Layer.succeed(WebExtension.Debugger)({
              attach: (target) => {
                attached.add(target.tabId);
                return Promise.resolve();
              },
              detach: () => Promise.resolve(),
              sendCommand: () => Promise.resolve({ frameTree: { frame: { url: `${app}/` } } }),
              onEvent,
              onDetach: makeEvent<[unknown, string]>(),
            }),
          ),
        ),
      );
      const engine = Context.get(services, PageEngine.PageEngine);
      yield* TestClock.adjust("1 minute");
      yield* engine.adopt(tabId);
      yield* onEvent.listening(1);

      let atMs = 90_000;
      let id = 0;
      const fire = (method: string, params: object) => onEvent.fire({ tabId }, method, params);
      /** A request of the document at `document`, through each address in turn. */
      const load = (document: string, ...urls: ReadonlyArray<string>) => {
        const requestId = `request-${++id}`;
        urls.forEach((url, hop) => {
          const own = document === "" ? url : document;
          fire("Network.requestWillBeSent", {
            requestId,
            documentURL: own,
            request: { url, method: "GET" },
            wallTime: atMs / 1000,
            timestamp: 1,
            ...(hop === 0 ? {} : { redirectResponse: { status: 302 } }),
          });
        });
        fire("Network.responseReceived", { requestId, response: { status: 200 }, timestamp: 2 });
        return requestId;
      };
      // Events are taken in their order, and a dialog in a tab gets the debugger attached there.
      let lastTab = tabId;
      const taken = Effect.suspend(() => {
        const next = ++lastTab;
        onEvent.fire({ tabId: next }, "Page.javascriptDialogOpening", {});
        return attached.first((known) => known === next);
      });
      const context = (contextId: number, origin: string) =>
        fire("Runtime.executionContextCreated", { context: { id: contextId, origin } });
      const print = (executionContextId: number | undefined, value: string) =>
        fire("Runtime.consoleAPICalled", {
          type: "log",
          args: [{ value }],
          timestamp: atMs,
          ...(executionContextId === undefined ? {} : { executionContextId }),
        });
      const read = (origin: string) =>
        Effect.gen(function* () {
          yield* taken;
          const { consoleEntries, networkEntries } = yield* engine.diagnostics({ tabId, origin });
          return [consoleEntries.map(({ text }) => text), networkEntries.map(({ url }) => url)];
        });

      context(1, app);
      context(2, login);
      print(1, "app");
      print(2, "frame of another site");
      print(undefined, "of nobody");
      load(`${app}/`, `${app}/api`);
      load(`${login}/frame`, `${login}/frame?token=1`);
      // The tab's own load goes by way of the login, and a request of the page is sent on there.
      load("", `${app}/account`, `${login}/authorize?state=2`, `${app}/home`);
      load(`${app}/`, `${app}/image`, `${login}/authorize?state=3`);
      fire("Log.entryAdded", { entry: { text: "whose?", timestamp: 90_000 } });
      fire("Log.entryAdded", { entry: { text: "login's", url: `${login}/x`, timestamp: 90_000 } });
      const kept = [["app"], [`${app}/api`, `${app}/account`, `${app}/home`, `${app}/image`]];
      assert.deepStrictEqual(yield* read(app), kept);

      // The user signs in, back to the agent's own site, with a code in the address.
      yield* engine.prepare(tabId, true);
      load("", `${app}/callback?code=4`);
      print(1, "typed by the user");
      yield* taken;
      yield* TestClock.adjust("1 minute");
      yield* engine.prepare(tabId, false);
      // What the browser says late, or again on attaching, is of the user's time all the same.
      yield* engine.adopt(tabId);
      context(1, app);
      atMs = 115_000;
      print(1, "typed by the user");
      load("", `${app}/callback?code=5`);
      assert.deepStrictEqual(yield* read(app), kept);
    }),
);

it.effect("a capture of what a window shows is dropped unless the tab was in front all along", () =>
  Effect.gen(function* () {
    const { api } = makeFakeBrowser();
    const tab = yield* Effect.promise(() => api.tabs.create({ url: "https://example.com/" }));
    // The start of a 1x1 PNG, which is as much of one as is read here.
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ";
    const get = api.tabs.get;
    const capture = (meanwhile: () => void) =>
      Effect.gen(function* () {
        const engine = yield* PageEngine.PageEngine;
        const page = { tabId: tab.id, origin: "https://example.com" };
        const size = { ok: true, url: "", title: "", width: 1, height: 1 } as const;
        return yield* engine.screenshot(page, { ...size, devicePixelRatio: 1 });
      }).pipe(
        Effect.provide(
          PageEngineDom.layer.pipe(
            Layer.provide(
              Layer.succeed(WebExtension.WebExtension)({
                ...api,
                tabs: {
                  ...api.tabs,
                  get: (id) => api.tabs.get(id),
                  captureVisibleTab: () => {
                    meanwhile();
                    return Promise.resolve(`data:image/png;base64,${png}`);
                  },
                },
              }),
            ),
          ),
        ),
        Effect.option,
      );

    assert.isTrue(Option.isSome(yield* capture(() => {})));
    // The user looks at another tab and comes back.
    const glanced = yield* capture(() => {
      api.tabs.onActivated.fire({ tabId: 7, windowId: 1 });
      api.tabs.onActivated.fire({ tabId: tab.id, windowId: 1 });
    });
    assert.isTrue(Option.isNone(glanced));
    // The tab itself goes to another site and comes back.
    const wandered = yield* capture(() => {
      const known = { id: tab.id, windowId: 1, url: "", title: "", active: true } as const;
      api.tabs.onUpdated.fire(tab.id, { status: "loading" }, { ...known, status: "loading" });
    });
    assert.isTrue(Option.isNone(wandered));
    // In a window of its own, the tab is in front there while the old window shows another.
    const moved = yield* capture(() => {
      api.tabs.get = (id) => get(id).then((known) => ({ ...known, windowId: 2 }));
    });
    assert.isTrue(Option.isNone(moved));
  }),
);

it("an agent tab's dialogs never block it: each gets the answer the agent set, once", () => {
  const nativeConfirm = vi.fn(() => true);
  vi.stubGlobal("alert", vi.fn());
  vi.stubGlobal("confirm", nativeConfirm);
  vi.stubGlobal(
    "prompt",
    vi.fn(() => "typed"),
  );
  vi.stubGlobal("location", { origin: "https://example.com" });
  const host = globalThis as unknown as {
    confirm: (message: string) => boolean;
    prompt: (message: string, value?: string) => string | null;
  };
  try {
    assert.deepStrictEqual(pageShim({ kind: "install", native: false }), { installed: true });
    // Unanswered, a question is dismissed, and kept for the agent with what the page got.
    assert.isFalse(host.confirm("Delete it?"));
    assert.deepStrictEqual(pageShim({ kind: "dialog" }), {
      dialog: {
        type: "confirm",
        message: "Delete it?",
        defaultValue: "",
        answered: { accept: false },
      },
    });
    pageShim({ kind: "answer", accept: true });
    assert.deepStrictEqual(pageShim({ kind: "dialog" }), {});
    assert.isTrue(host.confirm("Delete it?"));
    assert.isFalse(host.confirm("And this?"));
    pageShim({ kind: "answer", accept: true, promptText: "Ada" });
    pageShim({ kind: "answer", accept: true, promptText: "Ada" });
    assert.strictEqual(host.prompt("Name?", "x"), "Ada");
    assert.strictEqual(nativeConfirm.mock.calls.length, 0);
    // The user holding the tab sees the browser's own dialogs.
    pageShim({ kind: "install", native: true });
    // oxlint-disable-next-line effecttsgo/global-console -- what the shim records is the page's console
    console.log("theirs");
    pageShim({ kind: "install", native: false });
    assert.deepInclude(pageShim({ kind: "diagnostics", origin: "https://example.com" }), {
      consoleEntries: [],
    });
    pageShim({ kind: "install", native: true });
    assert.isTrue(host.confirm("Yours?"));
    assert.strictEqual(nativeConfirm.mock.calls.length, 1);
    pageShim({ kind: "remove" });
    assert.strictEqual(host.confirm, nativeConfirm);
  } finally {
    pageShim({ kind: "remove" });
    vi.unstubAllGlobals();
  }
});

/** Opens a page in a tab of the user's own, and waits until the worker is done with it. */
const visit = (worker: Worker, url: string) =>
  Effect.gen(function* () {
    const { id } = yield* Effect.promise(() => worker.browser.api.tabs.create({ url }));
    // Its span ends whatever the worker makes of the page, also when it leaves it alone.
    yield* worker.spans.ended(
      (span) => span.name === "Background.autoPair" && span.attributes.get("tabId") === id,
    );
    return id;
  });

const now = (worker: Worker) => snapshotWhere(worker, () => true);
const pairedIds = (worker: Worker) =>
  Effect.map(now(worker), (snapshot) =>
    snapshot.environments.map((environment): string => environment.environmentId),
  );
const urlOf = (worker: Worker, tabId: number) =>
  worker.browser.tabs().find((tab) => tab.id === tabId)?.url;

const withRemote = (token: string) =>
  `${SERVER}/pair-browser#token=${token}&also=${encodeURIComponent(`${REMOTE}/pair#token=remote`)}`;

it.effect("a local page adds another environment, and keeps this computer's socket", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    yield* visit(worker, withRemote("fresh"));
    assert.deepStrictEqual(yield* pairedIds(worker), ["env-work", "env-remote"]);
    assert.strictEqual(socket.readyState, 1);
    assert.lengthOf(
      worker.dials.filter((dial) => dial.url.host === "127.0.0.1:3773"),
      1,
    );
  }),
);

it.effect("a local page whose own token is refused pairs none of the links it lists", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    yield* pairAndConnect(worker);
    const tab = yield* visit(worker, withRemote("junk"));
    assert.deepStrictEqual(yield* pairedIds(worker), ["env-work"]);
    assert.include(urlOf(worker, tab), "#error=");
    // Nor does the page pair with a server its link names in its own place.
    yield* visit(worker, `${SERVER}/pair-browser?host=${encodeURIComponent(REMOTE)}#token=fresh`);
    assert.deepStrictEqual(yield* pairedIds(worker), ["env-work"]);
  }),
);

it.effect("a browser the user removed or disconnected waits to be paired by hand", () =>
  Effect.gen(function* () {
    const storage = yield* makeStorage;
    const first = yield* startWorkerOn(storage);
    yield* pairAndConnect(first);
    // Removed while it pairs again: the server still has to answer, and does not bring it back.
    const again = yield* first.popup
      .PairFromLink({ link: `${SERVER}/pair#token=slow` })
      .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(first.slow.asked);
    const queued = yield* first.popup
      .PairFromLink({ link: `${SERVER}/pair#token=queued` })
      .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
    // The popup's calls are handled in order, so it is in the queue by the time this returns.
    yield* first.popup.FocusAgentTab({ tabId: "ext:none" });
    yield* first.popup.RemoveEnvironment({ environmentId: EnvironmentId.make("env-work") });
    yield* Deferred.succeed(first.slow.answer, undefined);
    yield* Fiber.join(again);
    yield* Fiber.join(queued);
    assert.deepStrictEqual(yield* pairedIds(first), []);
    yield* storage.local.written(({ value }) =>
      value.includes('"removedEnvironments":["env-work"]'),
    );

    // The browser stops the worker at will. The same T3 Code may also answer on another port.
    const second = yield* startWorkerOn(storage);
    for (const origin of [SERVER, "http://localhost:4000"]) {
      second.browser.apps.add(origin);
      yield* visit(second, `${origin}/`);
    }
    assert.deepStrictEqual(yield* pairedIds(second), []);

    yield* visit(second, `${SERVER}/pair-browser#token=by-hand`);
    assert.deepStrictEqual(yield* pairedIds(second), ["env-work"]);
    (yield* Queue.take(second.sockets)).serverClose(4401, "session revoked");
    yield* snapshotWhere(second, (snapshot) => connectionOf(snapshot) === "revoked");
    yield* storage.local.written(({ value }) => value.includes('"revoked":true'));

    const third = yield* startWorkerOn(storage);
    third.browser.apps.add(SERVER);
    yield* visit(third, `${SERVER}/`);
    assert.strictEqual(connectionOf(yield* now(third)), "revoked");
    assert.notInclude(
      third.requests.map((sent) => sent.path),
      "/oauth/token",
    );
  }),
);

it.effect("a remote pairing page offers over another tab's offer and an earlier refusal", () =>
  Effect.gen(function* () {
    const storage = yield* makeStorage;
    const first = yield* startWorkerOn(storage);
    first.browser.apps.add(REMOTE);
    yield* visit(first, `${REMOTE}/`);
    yield* first.popup.DismissPairingOffer({ origin: REMOTE });
    yield* storage.session.written(({ value }) => value === JSON.stringify([REMOTE]));

    // "Not now" holds for the browser's run, which outlasts the worker.
    const worker = yield* startWorkerOn(storage);
    worker.browser.apps.add(REMOTE);
    yield* visit(worker, `${REMOTE}/`);
    assert.deepStrictEqual((yield* now(worker)).pairingOffers, []);

    const page = yield* visit(worker, `${REMOTE}/pair-browser#token=x`);
    assert.deepStrictEqual((yield* now(worker)).pairingOffers, [{ origin: REMOTE }]);
    yield* worker.popup.AcceptPairingOffer({ origin: REMOTE });
    assert.strictEqual(urlOf(worker, page), `${REMOTE}/pair-browser#paired`);

    const again = yield* visit(worker, `${REMOTE}/pair-browser#token=y`);
    assert.strictEqual(urlOf(worker, again), `${REMOTE}/pair-browser#paired`);

    // One the user paused is not said to be paired, nor resumed, until they accept the offer.
    const environmentId = EnvironmentId.make("env-remote");
    const isEnabled = Effect.map(now(worker), ({ environments }) => environments[0]?.enabled);
    yield* worker.popup.SetEnvironmentEnabled({ environmentId, enabled: false });
    const paused = yield* visit(worker, `${REMOTE}/pair-browser#token=z`);
    assert.strictEqual(urlOf(worker, paused), `${REMOTE}/pair-browser#token=z`);
    assert.isFalse(yield* isEnabled);
    const local = yield* visit(worker, withRemote("fresh"));
    assert.include(urlOf(worker, local), "#error=");
    assert.isFalse(yield* isEnabled);
    yield* worker.popup.AcceptPairingOffer({ origin: REMOTE });
    assert.strictEqual(urlOf(worker, paused), `${REMOTE}/pair-browser#paired`);
    assert.isTrue(yield* isEnabled);
  }),
);

it.effect("a page that takes the place of the one that offered to pair supplies no link", () =>
  Effect.gen(function* () {
    const hosted = "https://app.t3.codes";
    const worker = yield* startWorker;
    worker.browser.apps.add(hosted);
    yield* visit(worker, `${hosted}/`);
    assert.deepStrictEqual((yield* now(worker)).pairingOffers, [{ origin: hosted }]);

    // The hosted app may offer any server, so a page mistaken for it could as well.
    const { scripting } = worker.browser.api;
    scripting.executeScript = async (injection) => {
      const link = `${REMOTE}/pair#token=planted`;
      vi.stubGlobal("window", {});
      vi.stubGlobal("location", { origin: REMOTE, href: link, hash: "#token=planted" });
      const read = injection.func as unknown as (...args: ReadonlyArray<unknown>) => unknown;
      try {
        return [{ result: await read(...injection.args) }];
      } finally {
        vi.unstubAllGlobals();
      }
    };
    yield* Effect.flip(worker.popup.AcceptPairingOffer({ origin: hosted }));
    assert.deepStrictEqual(yield* pairedIds(worker), []);
  }),
);

it.effect("the store build looks at no page and pairs with nothing until the user agrees", () =>
  Effect.gen(function* () {
    const storage = yield* makeStorage;
    const worker = yield* startWorkerOn(storage);
    const scripted = vi.spyOn(worker.browser.api.scripting, "executeScript");
    const { id } = yield* Effect.promise(() =>
      worker.browser.api.tabs.create({ url: `${SERVER}/pair-browser#token=x` }),
    );
    assert.isTrue((yield* now(worker)).asksConsent);
    assert.deepStrictEqual(worker.requests, []);
    assert.strictEqual(scripted.mock.calls.length, 0);

    // The page that waited meanwhile pairs without being opened again.
    yield* worker.popup.Agree({});
    yield* snapshotWhere(worker, ({ environments }) => environments.length === 1);
    assert.strictEqual(urlOf(worker, id), `${SERVER}/pair-browser#paired`);

    yield* storage.local.written(({ key }) => key === "agreed");
    const restarted = yield* startWorkerOn(storage);
    assert.isUndefined((yield* now(restarted)).asksConsent);
    assert.lengthOf((yield* now(restarted)).environments, 1);

    // As when the browser could not save the answer: what was paired must not connect.
    yield* Effect.promise(() => storage.local.area.remove("agreed"));
    const unanswered = yield* startWorkerOn(storage);
    assert.isTrue((yield* now(unanswered)).asksConsent);
    assert.deepStrictEqual((yield* now(unanswered)).environments, []);
    assert.deepStrictEqual(unanswered.requests, []);
  }).pipe(Effect.provideService(WorkerState.AsksConsent, true)),
);
