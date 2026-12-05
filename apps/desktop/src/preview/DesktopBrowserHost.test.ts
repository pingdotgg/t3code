// @effect-diagnostics nodeBuiltinImport:off - Stands in for an Electron debugger.
import { describe, expect, it, vi } from "@effect/vitest";
import { DesktopBrowserEvent } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeEvents from "node:events";

import * as DesktopBrowserHost from "./DesktopBrowserHost.ts";

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(DesktopBrowserEvent));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeCdpReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number })),
);
const decodeScreenshotReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ id: Schema.Number, result: Schema.Struct({ data: Schema.String }) }),
  ),
);
const decodeCdpError = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ error: Schema.optional(Schema.Struct({ message: Schema.String })) }),
  ),
);
const decodeCdpMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.Number),
      method: Schema.optional(Schema.String),
      sessionId: Schema.optional(Schema.String),
    }),
  ),
);
const key = { threadId: "thread-1", tabId: "tab-1" };

/** A host whose client already draws `key` at full detail, so its screenshots go out at once. */
const makeDrawnHost = Effect.tap(DesktopBrowserHost.make, (host) =>
  Effect.sync(() => host.setCaptureDrawn(key, true)),
);
/** Sends a page command whose id the fake debugger records as it receives it. */
const command = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  id: number,
  method: string,
) =>
  host.handleCommandLine(
    encodeJson({
      type: "cdp",
      ...key,
      message: encodeJson({ id, method, params: { id }, sessionId: "t3-preview-page" }),
    }),
  );

const makeDebuggee = (
  options: {
    readonly deferFocus?: boolean;
    /** The guest is still loading its first page. */
    readonly loading?: boolean;
    /** Like a guest of a hidden window: it answers a capture only once Electron captures it. */
    readonly drawsOnlyWhenCaptured?: () => boolean;
    /** Electron's capture of this guest never settles. */
    readonly capturesStall?: () => boolean;
    readonly refuse?: (method: string, sessionId: string | undefined) => boolean;
    /** Answers a command at once with this value, unless it returns undefined. */
    readonly answer?: (method: string, sessionId: string | undefined) => unknown;
  } = {},
) => {
  const emitter = new NodeEvents.EventEmitter();
  const pending: Array<() => void> = [];
  const focusChanges: Array<() => void> = [];
  const sent: Array<unknown> = [];
  const methods: Array<string> = [];
  const sessionIds: Array<string | undefined> = [];
  const rejects: Array<() => void> = [];
  const sendWaiters: Array<() => void> = [];
  const focusEmulation: Array<boolean> = [];
  const focusEmulationCalls: Array<{
    readonly enabled: boolean;
    readonly sessionId: string | undefined;
  }> = [];
  const debuggee = Object.assign(emitter, {
    sendCommand: (
      method: string,
      params?: { id?: number; enabled?: boolean },
      sessionId?: string,
    ) =>
      new Promise((resolve, reject) => {
        if (options.refuse?.(method, sessionId)) {
          reject(new Error("Refused"));
          return;
        }
        if (method === "Target.getTargetInfo") {
          resolve({ targetInfo: { targetId: "GUEST" } });
          return;
        }
        if (method === "Emulation.setFocusEmulationEnabled") {
          focusEmulation.push(params?.enabled === true);
          focusEmulationCalls.push({ enabled: params?.enabled === true, sessionId });
          if (options.deferFocus) focusChanges.push(() => resolve({}));
          else resolve({});
          return;
        }
        const answer = options.answer?.(method, sessionId);
        if (answer !== undefined) {
          resolve(answer);
          return;
        }
        sent.push(params?.id);
        methods.push(method);
        sessionIds.push(sessionId);
        rejects.push(() => reject(new Error("Refused")));
        pending.push(() => resolve({ method }));
        sendWaiters.shift()?.();
      }),
  });
  let destroyed = false;
  let nativeCaptures = 0;
  let reloads = 0;
  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    reload: () => {
      reloads += 1;
    },
    capturePage: () => {
      nativeCaptures += 1;
      if (options.capturesStall?.()) return new Promise(() => {});
      if (options.drawsOnlyWhenCaptured?.()) pending.splice(0).forEach((resolve) => resolve());
      return Promise.resolve({});
    },
    getURL: () => "http://localhost/",
    getTitle: () => "Page",
    getUserAgent: () => "Electron",
    isLoadingMainFrame: () => options.loading === true,
    isDestroyed: () => destroyed,
  });
  return {
    tab: {
      webContents: webContents as unknown as Electron.WebContents,
      debugger: debuggee as unknown as Electron.Debugger,
    },
    emit: (method: string, params: unknown) => emitter.emit("message", {}, method, params, ""),
    navigate: () => webContents.emit("did-navigate"),
    reloads: () => reloads,
    /** The page's unsaved-changes guard blocks an unload, as Electron reports it; true if let through. */
    blockUnload: () => {
      let prevented = false;
      emitter.emit("message", {}, "Page.javascriptDialogOpening", { type: "beforeunload" }, "");
      webContents.emit("will-prevent-unload", {
        defaultPrevented: false,
        preventDefault: () => {
          prevented = true;
        },
      });
      emitter.emit("message", {}, "Page.javascriptDialogClosed", { result: prevented }, "");
      return prevented;
    },
    domReady: () => webContents.emit("dom-ready"),
    destroy: () => {
      destroyed = true;
    },
    failLoad: (code: number) =>
      webContents.emit("did-fail-load", {}, code, "Failed", "http://localhost/", true),
    /** Ids of the commands the debugger received, in order. */
    sent,
    /** Methods of the same commands, in order. */
    methods,
    /** Sessions of the same commands, in order; undefined for the page. */
    sessionIds,
    /** Refuses the pending command the debugger received with this id. */
    refuse: (id: number) => rejects[sent.indexOf(id)]?.(),
    focusEmulation,
    focusEmulationCalls,
    nativeCaptures: () => nativeCaptures,
    nextSend: () => new Promise<void>((resolve) => sendWaiters.push(resolve)),
    release: () => pending.splice(0).forEach((resolve) => resolve()),
    releaseFirst: () => pending.shift()?.(),
    settleFocus: () => focusChanges.splice(0).forEach((resolve) => resolve()),
  };
};

/** Commands wait behind a focus emulation change; it settles within a macrotask. */
// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary, not a wait for time
const settle = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

const takeEvents = (host: DesktopBrowserHost.DesktopBrowserHost["Service"], count: number) =>
  host.events.pipe(
    Stream.take(count),
    Stream.runCollect,
    Effect.map((lines) => lines.map((line) => decodeEvent(new TextDecoder().decode(line)))),
  );

/**
 * Ids of the replies the host sends, in order. A screenshot's reply leaves after its turn
 * has passed on, so by then the next waiting screenshot, if any, has been sent. Subscribe
 * before sending commands: a new subscriber releases the tab's relay. Screencast frames
 * go to `frames` by the session they were sent to.
 */
const watchReplies = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  frames: Array<string | undefined> = [],
  downloads: string[] = [],
) =>
  Effect.gen(function* () {
    const replies = yield* Queue.unbounded<number>();
    yield* host.events.pipe(
      Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
      Stream.runForEach((event) => {
        if (event.type !== "cdp") return Effect.void;
        const { id, method, sessionId } = decodeCdpMessage(event.message);
        if (id !== undefined) return Queue.offer(replies, id);
        if (method === "Page.screencastFrame") frames.push(sessionId);
        if (method === "Browser.downloadProgress") downloads.push(event.message);
        return Effect.void;
      }),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return replies;
  });

const enableDownloadEvents = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  replies: Queue.Queue<number>,
) =>
  Effect.gen(function* () {
    for (const [id, method, params] of [
      [1, "Target.setAutoAttach", {}],
      [
        2,
        "Browser.setDownloadBehavior",
        { behavior: "allowAndName", downloadPath: "/srv/downloads", eventsEnabled: true },
      ],
    ] as const) {
      yield* host.handleCommandLine(
        encodeJson({ type: "cdp", ...key, message: encodeJson({ id, method, params }) }),
      );
      expect(yield* Queue.take(replies)).toBe(id);
    }
  });

/** Whether the client should paint the guest, each time that changes. */
const watchPainting = (host: DesktopBrowserHost.DesktopBrowserHost["Service"]) =>
  Effect.gen(function* () {
    const painting: Array<boolean> = [];
    yield* host.painting.pipe(
      Stream.runForEach(({ active }) => Effect.sync(() => painting.push(active))),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return painting;
  });

/** The viewer sizes the host hands the renderer, each time one changes. */
const watchViewerSizes = (host: DesktopBrowserHost.DesktopBrowserHost["Service"]) =>
  Effect.gen(function* () {
    const sizes: Array<string | null> = [];
    yield* host.viewerSizes.pipe(
      Stream.runForEach(({ size }) =>
        Effect.sync(() => sizes.push(size && `${size.width}x${size.height}`)),
      ),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return sizes;
  });

describe("DesktopBrowserHost", () => {
  it.effect("announces tabs already attached to a backend that starts later", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      host.attach(key, makeDebuggee().tab);

      expect(yield* takeEvents(host, 1)).toEqual([{ type: "attached", ...key }]);
      expect(yield* takeEvents(host, 1)).toEqual([{ type: "attached", ...key }]);
    }),
  );

  it.effect("announces a guest still loading its first page only once that page is up", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const loading = makeDebuggee({ loading: true });
      const other = { ...key, tabId: "tab-2" };
      const reader = yield* takeEvents(host, 3).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      host.attach(key, loading.tab);
      host.setShown(key, true);
      host.attach(other, makeDebuggee().tab);
      loading.domReady();

      expect(yield* Fiber.join(reader)).toEqual([
        { type: "attached", ...other },
        { type: "attached", ...key },
        { type: "shown", ...key, shown: true },
      ]);
    }),
  );

  it.effect(
    "keeps a loading guest unannounced across a replaced navigation and a new backend",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const loading = makeDebuggee({ loading: true });
        const other = { ...key, tabId: "tab-2" };
        host.attach(key, loading.tab);
        loading.failLoad(-3);
        const reader = yield* takeEvents(host, 2).pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        host.attach(other, makeDebuggee().tab);
        loading.domReady();

        expect(yield* Fiber.join(reader)).toEqual([
          { type: "attached", ...other },
          { type: "attached", ...key },
        ]);
      }),
  );

  it.effect(
    "announces a first page that never comes up, but never a tab closed or destroyed first",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const closed = { ...key, tabId: "tab-2" };
        const destroyed = { ...key, tabId: "tab-3" };
        const destroyedGuest = makeDebuggee({ loading: true });
        const reader = yield* takeEvents(host, 1).pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        host.attach(closed, makeDebuggee({ loading: true }).tab);
        host.detach(closed);
        host.attach(destroyed, destroyedGuest.tab);
        destroyedGuest.destroy();
        host.attach(key, makeDebuggee({ loading: true }).tab);
        yield* TestClock.adjust("5 seconds");

        expect(yield* Fiber.join(reader)).toEqual([{ type: "attached", ...key }]);
      }),
  );

  it.effect(
    "re-sends shown and recording to a backend that starts later and when a tab attaches again",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        host.attach(key, makeDebuggee().tab);
        host.setShown(key, false);
        host.setRecording(key, true);
        const reader = yield* takeEvents(host, 8).pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        host.detach(key);
        host.attach(key, makeDebuggee().tab);
        host.setRecording(key, false);

        expect(yield* Fiber.join(reader)).toEqual([
          { type: "attached", ...key },
          { type: "shown", ...key, shown: false },
          { type: "recording", ...key, recording: true },
          { type: "detached", ...key },
          { type: "attached", ...key },
          { type: "shown", ...key, shown: false },
          { type: "recording", ...key, recording: true },
          { type: "recording", ...key, recording: false },
        ]);
      }),
  );

  it.effect("replays an explicit hidden report before announcing another tab", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const other = { ...key, tabId: "tab-2" };
      host.setShown(key, false);
      host.attach(key, makeDebuggee().tab);
      host.setShown(other, true);
      host.attach(other, makeDebuggee().tab);

      expect(yield* takeEvents(host, 3)).toEqual([
        { type: "attached", ...key },
        { type: "shown", ...key, shown: false },
        { type: "attached", ...other },
      ]);
    }),
  );

  it.effect(
    "hands the renderer the viewer size until the server lets go, exits, or the guest goes",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make;
        const sizes = yield* watchViewerSizes(host);
        const backend = yield* host.events.pipe(Stream.runDrain, Effect.forkScoped);
        yield* Effect.yieldNow;
        host.attach(key, makeDebuggee().tab);
        const viewerSize = (size: { width: number; height: number } | null) =>
          host.handleCommandLine(encodeJson({ type: "viewerSize", ...key, size }));

        yield* viewerSize({ width: 1200, height: 900 });
        yield* viewerSize({ width: 1200, height: 900 });
        yield* viewerSize({ width: 1000, height: 700 });
        yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
        yield* viewerSize({ width: 800, height: 600 });
        yield* Fiber.interrupt(backend);
        yield* viewerSize({ width: 700, height: 500 });
        host.detach(key);
        yield* Effect.yieldNow;

        expect(sizes).toEqual(["1200x900", "1000x700", null, "800x600", null, "700x500", null]);
      }),
  );

  it.effect("drops replies from a relay the server released", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const reader = yield* takeEvents(host, 2).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      const command = (id: number, method: string) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({ id, method, sessionId: "t3-preview-page" }),
          }),
        );
      yield* command(1, "Page.captureScreenshot");
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* command(2, "DOM.enable");
      yield* settle;
      debuggee.release();
      const [, reply] = yield* Fiber.join(reader);

      expect(reply).toMatchObject({ type: "cdp" });
      expect(decodeCdpReply((reply as { message: string }).message).id).toBe(2);
    }),
  );

  it.effect("flattens PNG screenshots onto white and leaves JPEG ones alone", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({
        answer: (method) =>
          method === "Page.captureScreenshot" ? { data: "captured" } : undefined,
      });
      host.attach(key, { ...debuggee.tab, flattenScreenshot: (data) => `flattened ${data}` });
      const reader = yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.filter((event) => event.type === "cdp"),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkScoped,
      );

      yield* Effect.yieldNow;
      const screenshot = (id: number, params: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({
              id,
              method: "Page.captureScreenshot",
              params,
              sessionId: "t3-preview-page",
            }),
          }),
        );
      yield* screenshot(1, { format: "png" });
      yield* screenshot(2, {});
      yield* screenshot(3, { format: "jpeg", quality: 80 });
      const replies = (yield* Fiber.join(reader)).map((event) =>
        decodeScreenshotReply((event as { message: string }).message),
      );

      expect(replies).toEqual([
        { id: 1, result: { data: "flattened captured" } },
        { id: 2, result: { data: "flattened captured" } },
        { id: 3, result: { data: "captured" } },
      ]);
    }),
  );

  it.effect("sends a page one screenshot at a time", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "DOM.enable");
      yield* settle;
      expect(debuggee.sent).toEqual([1, 3]);

      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.sent).toEqual([1, 3, 2]);
    }),
  );

  it.effect(
    "sends a screenshot once the client draws the guest at full detail, or soon after",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make;
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab);
        const replies = yield* watchReplies(host);

        yield* command(host, 1, "Page.captureScreenshot");
        yield* settle;
        expect(debuggee.sent).toEqual([]);
        host.setCaptureDrawn(key, true);
        yield* settle;
        expect(debuggee.sent).toEqual([1]);
        debuggee.releaseFirst();
        expect(yield* Queue.take(replies)).toBe(1);

        // A client that never draws, such as a hidden window, only delays the capture.
        host.setCaptureDrawn(key, false);
        yield* command(host, 2, "Page.captureScreenshot");
        yield* settle;
        expect(debuggee.sent).toEqual([1]);
        yield* TestClock.adjust("1 second");
        yield* settle;
        expect(debuggee.sent).toEqual([1, 2]);
      }).pipe(Effect.scoped),
  );

  it.effect("prods a guest its window stopped drawing until what waits on it settles", () =>
    Effect.gen(function* () {
      let drawsWhenCaptured = true;
      let capturesStall = false;
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({
        drawsOnlyWhenCaptured: () => drawsWhenCaptured,
        capturesStall: () => capturesStall,
      });
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* settle;
      expect(debuggee.sent).toEqual([1]);
      yield* TestClock.adjust("250 millis");
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.nativeCaptures()).toBe(1);

      // A wait that settles within a frame is never prodded.
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(3);
      yield* TestClock.adjust("1 second");
      expect(debuggee.nativeCaptures()).toBe(1);

      // A long wait is prodded less often as it goes on, once per tick though it holds focus too.
      drawsWhenCaptured = false;
      yield* command(host, 4, "Page.captureScreenshot");
      yield* settle;
      for (const [wait, prods] of [
        ["250 millis", 2],
        ["500 millis", 3],
        ["1 second", 4],
        ["2 seconds", 5],
        ["2 seconds", 6],
      ] as const) {
        yield* TestClock.adjust(wait);
        expect(debuggee.nativeCaptures()).toBe(prods);
      }
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(4);
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(6);

      // A command that outlasts its first prod is painted like a capture, which also unthrottles it.
      // A wait the agent's turn gave up on is no longer prodded.
      yield* command(host, 5, "Runtime.evaluate");
      yield* settle;
      painting.length = 0;
      yield* TestClock.adjust("250 millis");
      expect(debuggee.nativeCaptures()).toBe(7);
      expect(painting).toEqual([true]);
      yield* host.handleCommandLine(
        encodeJson({ type: "turn", threadId: key.threadId, active: false }),
      );
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(7);
      expect(painting).toEqual([true, false]);
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(5);

      // Captures Electron never settles pile up no further than two.
      capturesStall = true;
      yield* command(host, 6, "Runtime.evaluate");
      yield* settle;
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(9);
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(6);
      // Even across a reattach of the same guest, as when DevTools closes.
      host.detach(key);
      host.attach(key, debuggee.tab);
      const reattached = yield* watchReplies(host);
      yield* command(host, 7, "Runtime.evaluate");
      yield* settle;
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(9);
      debuggee.releaseFirst();
      expect(yield* Queue.take(reattached)).toBe(7);
    }).pipe(Effect.scoped),
  );

  // regression: #51945 Playwright's setup of an iframe that went away kept capturing for days
  it.effect("stops prodding for a command sent to a frame that detached unanswered", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      yield* watchReplies(host);
      debuggee.emit("Target.attachedToTarget", {
        sessionId: "FRAME-SESSION",
        targetInfo: { targetId: "FRAME", type: "iframe" },
      });

      // No agent turn is running: Playwright sets up each new frame on its own.
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 1,
            method: "Runtime.runIfWaitingForDebugger",
            params: { id: 1 },
            sessionId: "FRAME-SESSION",
          }),
        }),
      );
      yield* settle;
      expect(debuggee.sessionIds).toEqual(["FRAME-SESSION"]);
      debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME-SESSION" });
      yield* TestClock.adjust("10 seconds");
      const afterDetach = debuggee.nativeCaptures();

      yield* TestClock.adjust("1 hour");
      expect(debuggee.nativeCaptures()).toBe(afterDetach);
    }).pipe(Effect.scoped),
  );

  // Each focus hold re-took Chromium's "Capturing" wake lock, so an idle page kept the display on.
  it.effect("leaves an idle guest unfocused while Playwright sets up targets the page starts", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      yield* watchReplies(host);
      const send = (id: number, method: string, sessionId: string) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({ id, method, params: { id }, sessionId }),
          }),
        );

      // What Playwright sends, outside any turn, for a worker the page starts...
      debuggee.emit("Target.attachedToTarget", {
        sessionId: "WORKER-SESSION",
        targetInfo: { targetId: "WORKER", type: "worker" },
      });
      yield* send(1, "Runtime.enable", "WORKER-SESSION");
      yield* send(2, "Network.enable", "WORKER-SESSION");
      yield* send(3, "Runtime.runIfWaitingForDebugger", "WORKER-SESSION");
      yield* send(4, "Target.setAutoAttach", "WORKER-SESSION");
      // ...and for a target it does not drive, such as a service worker.
      yield* send(5, "Runtime.runIfWaitingForDebugger", "SERVICE-WORKER-SESSION");
      yield* send(6, "Target.detachFromTarget", "t3-preview-page");
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2, 3, 4, 5, 6]);

      yield* TestClock.adjust("1 hour");
      expect(debuggee.focusEmulation).toEqual([]);
      expect(debuggee.nativeCaptures()).toBe(0);

      yield* command(host, 7, "Runtime.evaluate");
      yield* settle;
      expect(debuggee.focusEmulation).toEqual([true]);
    }).pipe(Effect.scoped),
  );

  it.effect("stops waiting on a screenshot the page navigated away from", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      debuggee.navigate();
      expect(debuggee.sent).toEqual([1, 2]);

      // The superseded screenshot answering late must not start a third beside the second.
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.sent).toEqual([1, 2]);

      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(2);
      expect(debuggee.sent).toEqual([1, 2, 3]);
    }),
  );

  it.effect("drops screenshots a released relay left waiting", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* command(host, 3, "Page.captureScreenshot");
      expect(debuggee.sent).toEqual([1]);

      const sent = debuggee.nextSend();
      debuggee.release();
      yield* Effect.promise(() => sent);
      expect(debuggee.sent).toEqual([1, 3]);
    }),
  );

  it.effect("emulates focus while the server drives a guest, then lets a hidden one throttle", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "DOM.enable");
      yield* settle;
      expect(debuggee.focusEmulation).toEqual([true]);
      expect(debuggee.sent).toEqual([1]);
      debuggee.release();
      yield* settle;

      yield* TestClock.adjust("4 seconds");
      yield* command(host, 2, "Input.dispatchMouseEvent");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("4 seconds");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* TestClock.adjust("10 seconds");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      expect(debuggee.focusEmulation).toEqual([true, false, true]);
      expect(debuggee.sent).toEqual([1, 2, 3]);
    }),
  );

  it.effect("keeps a guest focused while a command it is running is still pending", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      // An evaluation awaiting the page's next frame, which a throttled guest never paints.
      yield* command(host, 1, "Runtime.evaluate");
      yield* settle;
      expect(debuggee.sent).toEqual([1]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle once Chromium can no longer answer its pending command", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "Runtime.evaluate");
      yield* settle;
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      // A command the old document never answers.
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2]);
      debuggee.navigate();
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false, true, false]);
    }),
  );

  it.effect("keeps a guest focused for the screenshot a navigation lets start", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      debuggee.navigate();
      expect(debuggee.sent).toEqual([1, 2]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);
    }),
  );

  it.effect("never sends a screenshot a navigation superseded while focus was changing", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({ deferFocus: true });
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      debuggee.navigate();
      debuggee.settleFocus();
      yield* settle;
      // Two captures in flight would undo the one-at-a-time guard.
      expect(debuggee.sent).toEqual([2]);
    }),
  );

  it.effect("keeps a guest focused when its turn starts after the agent's first command", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeJson({ type: "turn", threadId: key.threadId, active }));

      yield* command(host, 1, "Input.dispatchKeyEvent");
      yield* settle;
      yield* turn(true);
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* turn(false);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle through a turn that only sent it housekeeping", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      yield* host.handleCommandLine(
        encodeJson({ type: "turn", threadId: key.threadId, active: true }),
      );

      // Playwright re-enabling a domain after a reload is not the agent using the tab.
      yield* command(host, 1, "Runtime.enable");
      yield* settle;
      // The relay resets Runtime before a connection's first enable: answer the disable, then the enable.
      debuggee.release();
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      yield* command(host, 2, "Runtime.evaluate");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false, true]);
    }),
  );

  it.effect(
    "emulates focus in a late cross-site frame without holding the page behind its reply",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const debuggee = makeDebuggee({ deferFocus: true });
        host.attach(key, debuggee.tab);

        yield* command(host, 1, "DOM.enable");
        yield* settle;
        debuggee.settleFocus();
        yield* settle;

        debuggee.emit("Target.attachedToTarget", {
          sessionId: "LATE-FRAME-SESSION",
          targetInfo: { targetId: "LATE-FRAME", type: "iframe" },
        });
        debuggee.emit("Target.detachedFromTarget", { sessionId: "LATE-FRAME-SESSION" });
        yield* settle;
        yield* command(host, 2, "DOM.getDocument");
        yield* settle;

        expect(debuggee.focusEmulationCalls).toContainEqual({
          enabled: true,
          sessionId: "LATE-FRAME-SESSION",
        });
        expect(debuggee.sent).toContain(2);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps a guest the agent used focused through its turn's pauses", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeJson({ type: "turn", threadId: key.threadId, active }));

      yield* turn(true);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([]);

      yield* command(host, 1, "Input.dispatchKeyEvent");
      yield* settle;
      debuggee.release();
      yield* settle;
      // The model thinks between steps; a focus-sensitive menu must not blur meanwhile.
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* turn(false);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect(
    "ends a command's hold with the turn that sent it, even if Chromium never answers",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab);
        yield* host.handleCommandLine(
          encodeJson({ type: "turn", threadId: key.threadId, active: true }),
        );

        // A screenshot of a hidden guest the server already gave up on.
        yield* command(host, 1, "Page.captureScreenshot");
        yield* settle;
        expect(debuggee.sent).toEqual([1]);
        yield* host.handleCommandLine(
          encodeJson({ type: "turn", threadId: key.threadId, active: false }),
        );
        yield* TestClock.adjust("1 minute");
        expect(debuggee.focusEmulation).toEqual([true, false]);
      }),
  );

  it.effect("ends the agent's own session's holds with its turn, but not a viewer's stream", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeJson({ type: "turn", threadId: key.threadId, active }));

      // The server's own CDP session, evaluating a promise that never settles.
      yield* turn(true);
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Runtime.evaluate", sessionId: "t3-preview-page-1" });
      yield* settle;
      yield* turn(false);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      // A viewer streaming the guest keeps it focused through a turn's end.
      yield* turn(true);
      yield* raw({ id: 3, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(3);
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* settle;
      yield* turn(false);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false, true]);
    }),
  );

  it.effect("paints for a screenshot queued behind one its viewer abandoned mid-capture", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* settle;
      yield* raw({
        id: 3,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(3);
      expect(painting).toEqual([true]);

      // The agent's screenshot waits its turn; painting lets the abandoned one finish first.
      yield* command(host, 4, "Page.captureScreenshot");
      yield* settle;
      expect(painting).toEqual([true]);
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(2);
      yield* settle;
      expect(debuggee.sent).toEqual([undefined, 4]);
      expect(painting).toEqual([true]);
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(4);
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("stops painting for a queued screenshot once its session detaches", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeJson({ type: "turn", threadId: key.threadId, active }));

      // The agent's screenshot is abandoned at turn end; a viewer's waits behind it, then leaves.
      yield* turn(true);
      yield* command(host, 1, "Page.captureScreenshot");
      yield* settle;
      yield* turn(false);
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* raw({ id: 3, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* settle;
      expect(painting).toEqual([true]);
      yield* raw({
        id: 4,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(4);

      // The agent's answers late; the viewer's is dropped unsent, so nothing is left to paint.
      debuggee.release();
      yield* settle;
      expect(debuggee.sent).toEqual([1]);
      expect(painting).toEqual([true, false]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("never sends a screenshot whose session detached while focus was changing", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({ deferFocus: true });
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* raw({
        id: 3,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(3);
      debuggee.settleFocus();
      yield* settle;
      expect(debuggee.sent).toEqual([]);
    }),
  );

  it.effect("holds no focus for a screenshot still queued when the agent's turn ends", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const painting = yield* watchPainting(host);
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeJson({ type: "turn", threadId: key.threadId, active }));

      yield* turn(true);
      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      yield* turn(false);
      yield* settle;
      expect(painting).toEqual([true]);

      // The first answers late; the second still goes in turn, painting but holding no focus.
      debuggee.releaseFirst();
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
      expect(painting).toEqual([true]);
      debuggee.release();
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle when Chromium refuses a viewer's screencast", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({ refuse: (method) => method === "Page.startScreencast" });
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* settle;
      expect(painting).toEqual([true, false]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle after a person's input through a viewer that then closed", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* host.handleCommandLine(
        encodeJson({ type: "turn", threadId: key.threadId, active: true }),
      );
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 3, method: "Input.dispatchMouseEvent", sessionId: "t3-preview-page-1" });
      yield* settle;
      debuggee.release();
      yield* raw({
        id: 4,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("keeps a page's screencast when a child session's screencast is refused", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({
        refuse: (method, sessionId) => method === "Page.startScreencast" && sessionId !== undefined,
      });
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* command(host, 1, "Page.startScreencast");
      yield* settle;
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.startScreencast", sessionId: "child-frame" });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);
    }),
  );

  it.effect("ignores a screencast that arrives on a session after it detached", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({
        id: 2,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle once the session waiting on its command detaches", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      // A viewer's own CDP session, closed while its still of a hidden guest is pending.
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* raw({
        id: 3,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("never sends a screenshot queued by a session that has since detached", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* command(host, 2, "Page.captureScreenshot");
      yield* raw({ id: 3, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* raw({
        id: 4,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      yield* settle;
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(4);
      // The dropped screenshot's error reply leaves as the first frees its turn.
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([3, 2]);
      yield* settle;
      expect(debuggee.sent).toEqual([2]);

      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("keeps a streamed guest focused until its screencast ends", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "Page.startScreencast");
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* command(host, 2, "Page.stopScreencast");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      // A viewer whose connection went away without stopping its screencast.
      yield* command(host, 3, "Page.startScreencast");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false, true, false]);
    }),
  );

  it.effect("keeps a guest focused while any of its screencasts runs", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      // Two viewers, or a viewer and a recording, each on its own session.
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* raw({ id: 5, method: "Page.stopScreencast", sessionId: "t3-preview-page-1" });
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* raw({
        id: 6,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-2" },
      });
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("finds the frame under the mouse only on a guest the window does not show", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const move = (id: number) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({
              id,
              method: "Input.dispatchMouseEvent",
              params: { id, type: "mouseMoved", x: 5, y: 5 },
              sessionId: "t3-preview-page",
            }),
          }),
        );

      // No cross-site frame is attached yet.
      yield* move(1);
      yield* settle;
      expect(debuggee.methods).toEqual(["Input.dispatchMouseEvent"]);
      debuggee.release();

      debuggee.emit("Target.attachedToTarget", {
        sessionId: "FRAME-SESSION",
        targetInfo: { targetId: "FRAME", type: "iframe" },
      });
      yield* move(2);
      yield* settle;
      expect(debuggee.methods.at(-1)).toBe("Page.getLayoutMetrics");
      // A lookup that fails leaves the event on the page.
      debuggee.releaseFirst();
      yield* settle;
      expect(debuggee.methods.at(-1)).toBe("Input.dispatchMouseEvent");
      debuggee.release();

      host.setShown(key, true);
      yield* move(3);
      yield* settle;
      debuggee.release();
      host.setShown(key, false);
      debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME-SESSION" });
      yield* move(4);
      yield* settle;
      expect(debuggee.methods.slice(-2)).toEqual([
        "Input.dispatchMouseEvent",
        "Input.dispatchMouseEvent",
      ]);
      expect(debuggee.methods.filter((method) => method === "Page.getLayoutMetrics")).toHaveLength(
        1,
      );
    }),
  );

  // regression: #44003 agent typing into a cross-site iframe field was refused while the preview was unfocused
  it.effect("types into the cross-site frame holding an unfocused guest's focus", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      // The page's focus is an iframe whose document it cannot read; that frame focuses a field.
      const debuggee = makeDebuggee({
        answer: (method, sessionId) => {
          if (method === "Runtime.evaluate") {
            return sessionId === undefined
              ? { result: { type: "object", objectId: "FOCUSED-IFRAME" } }
              : { result: { type: "object", subtype: "null", value: null } };
          }
          if (method === "DOM.describeNode") return { node: { frameId: "FRAME" } };
          if (method === "Runtime.releaseObject") return {};
          return undefined;
        },
      });
      host.attach(key, debuggee.tab);
      const errors: Array<string> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "cdp") return;
            const { error } = decodeCdpError(event.message);
            if (error) errors.push(error.message);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      debuggee.emit("Target.attachedToTarget", {
        sessionId: "FRAME-SESSION",
        targetInfo: { targetId: "FRAME", type: "iframe" },
      });

      yield* command(host, 1, "Input.insertText");
      yield* settle;
      debuggee.release();
      yield* settle;

      expect(errors).toEqual([]);
      expect(debuggee.methods).toContain("Input.insertText");
      expect(debuggee.sessionIds[debuggee.methods.indexOf("Input.insertText")]).toBe(
        "FRAME-SESSION",
      );
      expect(debuggee.focusEmulationCalls).toContainEqual({ enabled: true, sessionId: undefined });
      expect(debuggee.focusEmulationCalls).toContainEqual({
        enabled: true,
        sessionId: "FRAME-SESSION",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("fails mouse input whose frame detaches before taking it, then moves on", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const lookup: Record<string, unknown> = {
        "Page.getLayoutMetrics": { cssLayoutViewport: { pageX: 0, pageY: 0 } },
        "DOM.getNodeForLocation": { backendNodeId: 1 },
        "DOM.describeNode": { node: { frameId: "FRAME" } },
        "DOM.getBoxModel": {
          model: {
            content: [0, 0, 100, 0, 100, 100, 0, 100],
            border: [0, 0, 100, 0, 100, 100, 0, 100],
            width: 100,
            height: 100,
          },
        },
      };
      const debuggee = makeDebuggee({ answer: (method) => lookup[method] });
      host.attach(key, debuggee.tab);
      const errors: Array<string> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "cdp") return;
            const { error } = decodeCdpError(event.message);
            if (error) errors.push(error.message);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      const mouse = (id: number, type: string) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({
              id,
              method: "Input.dispatchMouseEvent",
              params: { id, type, x: 5, y: 5 },
              sessionId: "t3-preview-page",
            }),
          }),
        );

      debuggee.emit("Target.attachedToTarget", {
        sessionId: "FRAME-SESSION",
        targetInfo: { targetId: "FRAME", type: "iframe" },
      });
      yield* mouse(1, "mousePressed");
      yield* settle;
      expect(debuggee.sessionIds).toEqual(["FRAME-SESSION"]);

      // Chromium never acknowledges input on a frame that detaches first.
      debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME-SESSION" });
      yield* settle;
      expect(errors).toEqual([expect.stringContaining("went away before it took this input")]);
      yield* mouse(2, "mouseReleased");
      yield* settle;
      expect(debuggee.sessionIds).toEqual(["FRAME-SESSION", undefined]);
    }),
  );

  it.effect("paints a hidden guest only while the screenshot it is taking is pending", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const painting = yield* watchPainting(host);

      yield* command(host, 1, "DOM.enable");
      yield* settle;
      expect(painting).toEqual([]);

      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      expect(painting).toEqual([true]);

      // The first answers once the guest paints; the queued one then takes its turn.
      debuggee.release();
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2, 3]);
      debuggee.release();
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("stops painting for a screenshot Chromium never answers once its document goes", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const painting = yield* watchPainting(host);
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeJson({ type: "turn", threadId: key.threadId, active }));

      // The server gave up on it, and the agent's turn ends; Chromium still holds the capture.
      yield* turn(true);
      yield* command(host, 1, "Page.captureScreenshot");
      yield* settle;
      yield* turn(false);
      yield* settle;
      expect(painting).toEqual([true]);

      // The page loads a new document, which also frees the screenshot turn.
      debuggee.navigate();
      expect(painting).toEqual([true, false]);
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      debuggee.navigate();
      yield* settle;
      expect(painting).toEqual([true, false, true, false]);

      // The server releases the relay; Chromium still holds the capture.
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* settle;
      expect(painting).toEqual([true, false, true, false, true]);

      // The guest detaches; a replacement starts with no screenshot pending.
      const replacement = makeDebuggee();
      host.attach(key, replacement.tab);
      expect(painting).toEqual([true, false, true, false, true, false]);
      yield* command(host, 4, "Page.captureScreenshot");
      yield* settle;
      host.detach(key);
      yield* settle;
      expect(painting).toEqual([true, false, true, false, true, false, true, false]);
    }),
  );

  it.effect("paints a streamed guest until its last screencast ends", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* raw({ id: 5, method: "Page.stopScreencast", sessionId: "t3-preview-page-1" });
      yield* settle;
      debuggee.release();
      yield* settle;
      expect(painting).toEqual([true]);

      yield* raw({
        id: 6,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-2" },
      });
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("keeps a guest's one screencast running until its last streaming session stops", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const frames: Array<string | undefined> = [];
      const replies = yield* watchReplies(host, frames);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      const nativeStops = () =>
        debuggee.methods.filter((method) => method === "Page.stopScreencast").length;

      // A viewer and a recording share Chromium's single screencast for the guest.
      yield* raw({ id: 0, method: "Target.setAutoAttach", params: { autoAttach: true } });
      expect(yield* Queue.take(replies)).toBe(0);
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* settle;
      debuggee.release();
      yield* raw({ id: 5, method: "Page.stopScreencast", sessionId: "t3-preview-page-1" });
      yield* settle;
      expect(nativeStops(), "stopped the screencast another session still streams").toBe(0);
      debuggee.emit("Page.screencastFrame", { data: "frame", sessionId: 1 });
      yield* settle;
      expect(frames, "sent a stopped or idle session the screencast's frames").toEqual([
        "t3-preview-page-2",
      ]);

      yield* raw({ id: 6, method: "Page.stopScreencast", sessionId: "t3-preview-page-2" });
      yield* settle;
      expect(nativeStops()).toBe(1);
    }),
  );

  it.effect("keeps a session's screencast when another of its starts is refused", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const frames: Array<string | undefined> = [];
      const replies = yield* watchReplies(host, frames);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 0, method: "Target.setAutoAttach", params: { autoAttach: true } });
      expect(yield* Queue.take(replies)).toBe(0);
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({
        id: 2,
        method: "Page.startScreencast",
        params: { id: 2 },
        sessionId: "t3-preview-page-1",
      });
      yield* raw({
        id: 3,
        method: "Page.startScreencast",
        params: { id: 3 },
        sessionId: "t3-preview-page-1",
      });
      yield* settle;
      debuggee.refuse(2);
      debuggee.release();
      expect([yield* Queue.take(replies), yield* Queue.take(replies)].toSorted()).toEqual([2, 3]);
      yield* settle;
      expect(debuggee.methods).not.toContain("Page.stopScreencast");
      debuggee.emit("Page.screencastFrame", { data: "frame", sessionId: 1 });
      yield* settle;
      expect(frames).toContain("t3-preview-page-1");

      // A refused replacement leaves the session's running stream, shared with another session.
      yield* raw({ id: 4, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(4);
      yield* raw({
        id: 5,
        method: "Page.startScreencast",
        params: { id: 5 },
        sessionId: "t3-preview-page-2",
      });
      yield* raw({
        id: 6,
        method: "Page.startScreencast",
        params: { id: 6 },
        sessionId: "t3-preview-page-1",
      });
      yield* settle;
      debuggee.refuse(6);
      debuggee.release();
      expect([yield* Queue.take(replies), yield* Queue.take(replies)].toSorted()).toEqual([5, 6]);
      yield* raw({
        id: 7,
        method: "Page.screencastFrameAck",
        params: { sessionId: 1 },
        sessionId: "t3-preview-page-1",
      });
      expect(yield* Queue.take(replies)).toBe(7);
      yield* settle;
      frames.length = 0;
      debuggee.emit("Page.screencastFrame", { data: "frame", sessionId: 2 });
      yield* settle;
      expect(frames).toEqual(["t3-preview-page-1", "t3-preview-page-2"]);
    }),
  );

  it.effect("stops a guest's screencast once its last streaming session detaches", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      const nativeStops = () =>
        debuggee.methods.filter((method) => method === "Page.stopScreencast").length;

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* settle;
      debuggee.release();
      // Streamers go without stopping, such as viewers that closed.
      yield* raw({
        id: 5,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      yield* settle;
      expect(nativeStops(), "stopped the screencast another session still streams").toBe(0);
      yield* raw({
        id: 6,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-2" },
      });
      const answered = [];
      for (let reply = 0; reply < 4; reply++) answered.push(yield* Queue.take(replies));
      expect(answered.toSorted()).toEqual([3, 4, 5, 6]);
      yield* settle;
      expect(nativeStops()).toBe(1);
    }),
  );

  it.effect("stops a screencast whose start lands after its session detached", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee({ deferFocus: true });
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      // The start waits on focus emulation while the viewer closes.
      yield* raw({ id: 2, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({
        id: 3,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(3);
      debuggee.settleFocus();
      yield* settle;
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(2);
      yield* settle;
      expect(debuggee.methods.at(-1), "left the late screencast running").toBe(
        "Page.stopScreencast",
      );
    }),
  );

  it.effect("saves a server tab's download under its CDP guid where the server asked", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const paths: Array<string> = [];
      const item = {
        setSavePath: (path: string) => void paths.push(path),
      } as unknown as Electron.DownloadItem;

      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);
      const sent = debuggee.nextSend();
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 1,
            method: "Browser.setDownloadBehavior",
            params: { behavior: "allowAndName", downloadPath: "/srv/downloads" },
          }),
        }),
      );
      yield* Effect.promise(() => sent);
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      debuggee.emit("Page.downloadWillBegin", { guid: "guid-1", suggestedFilename: "r.csv" });
      expect(host.placeDownload(makeDebuggee().tab.webContents, item)).toBe(false);
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(true);
      expect(paths).toEqual(["/srv/downloads/guid-1"]);
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);
    }),
  );

  it.effect.each(["CDP", "Electron"])(
    "forwards a human download only after its copy finishes when %s completes first",
    (first) =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const debuggee = makeDebuggee({ answer: () => ({}) });
        host.attach(key, debuggee.tab);
        const downloads: string[] = [];
        const replies = yield* watchReplies(host, [], downloads);
        yield* enableDownloadEvents(host, replies);

        const copied = yield* Deferred.make<void>();
        let savePath = "";
        const item = Object.assign(new NodeEvents.EventEmitter(), {
          setSavePath: (path: string) => {
            savePath = path;
          },
          getSavePath: () => savePath,
          getFilename: () => "r.csv",
        });
        debuggee.emit("Page.downloadWillBegin", { guid: "human" });
        expect(
          host.placeDownload(
            debuggee.tab.webContents,
            item as unknown as Electron.DownloadItem,
            (source, name) => {
              expect([source, name]).toEqual(["/srv/downloads/human", "r.csv"]);
              return Deferred.await(copied);
            },
          ),
        ).toBe(true);

        const completed = { guid: "human", state: "completed" };
        if (first === "Electron") item.emit("done", {}, "completed");
        debuggee.emit("Page.downloadProgress", completed);
        yield* settle;
        expect(downloads, "Playwright can delete the staged download before the copy").toEqual([]);
        if (first === "CDP") item.emit("done", {}, "completed");

        // Other downloads can complete even while this copy is waiting.
        const agent = { guid: "agent", state: "completed" };
        debuggee.emit("Page.downloadWillBegin", { guid: "agent" });
        expect(
          host.placeDownload(debuggee.tab.webContents, item as unknown as Electron.DownloadItem),
        ).toBe(true);
        debuggee.emit("Page.downloadProgress", agent);
        const progress = (params: typeof completed) =>
          encodeJson({ method: "Browser.downloadProgress", params });
        yield* settle;
        expect(downloads).toEqual([progress(agent)]);
        yield* Deferred.succeed(copied, undefined);
        yield* settle;
        expect(downloads).toEqual([progress(agent), progress(completed)]);
        yield* TestClock.adjust("30 seconds");
        expect(downloads).toEqual([progress(agent), progress(completed)]);
      }),
  );

  it.effect("forwards a held completion once when the copy outlasts 30 seconds", () => {
    const warnings: unknown[] = [];
    return Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({ answer: () => ({}) });
      host.attach(key, debuggee.tab);
      const downloads: string[] = [];
      const replies = yield* watchReplies(host, [], downloads);
      yield* enableDownloadEvents(host, replies);

      const copied = yield* Deferred.make<void>();
      let copyFinished = false;
      const item = Object.assign(new NodeEvents.EventEmitter(), {
        setSavePath: () => {},
        getSavePath: () => "/srv/downloads/human",
        getFilename: () => "r.csv",
      });
      debuggee.emit("Page.downloadWillBegin", { guid: "human" });
      expect(
        host.placeDownload(debuggee.tab.webContents, item as unknown as Electron.DownloadItem, () =>
          Deferred.await(copied).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                copyFinished = true;
              }),
            ),
          ),
        ),
      ).toBe(true);
      const params = { guid: "human", state: "completed" };
      debuggee.emit("Page.downloadProgress", params);
      item.emit("done", {}, "completed");
      yield* TestClock.adjust("29999 millis");
      expect(downloads).toEqual([]);
      expect(warnings).toEqual([]);

      yield* TestClock.adjust("1 millis");
      const completion = encodeJson({ method: "Browser.downloadProgress", params });
      expect(downloads).toEqual([completion]);
      expect(warnings).toHaveLength(1);
      expect(copyFinished).toBe(false);

      yield* Deferred.succeed(copied, undefined);
      yield* settle;
      expect(copyFinished).toBe(true);
      expect(downloads).toEqual([completion]);
      expect(warnings).toHaveLength(1);
    }).pipe(
      Effect.provide(
        Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(message);
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    );
  });

  it.effect("tells a download the person clicked from one the agent's input started", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({ id: 1, method: "DOM.getDocument", params: {} }),
        }),
      );
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(true);
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 2,
            method: "Input.dispatchMouseEvent",
            params: { type: "mousePressed", x: 1, y: 1 },
          }),
        }),
      );
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);
    }),
  );

  it.effect("stops crediting the agent once a person acts through a viewer", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      const viewer = (id: number, method: string, type: string) =>
        raw({ id, method, params: { type }, sessionId: "t3-preview-page-1" });
      const led = () => host.agentLedPage(debuggee.tab.webContents);

      yield* command(host, 1, "DOM.getDocument");
      expect(led()).toBe(false);
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });

      for (const [method, type] of [
        ["Input.dispatchKeyEvent", "rawKeyDown"],
        ["Input.dispatchMouseEvent", "mousePressed"],
        ["Input.dispatchTouchEvent", "touchStart"],
      ] as const) {
        yield* command(host, 4, "Runtime.evaluate");
        expect(led()).toBe(true);
        // The viewer's pointer only passes over the page the agent drives.
        yield* viewer(5, "Input.dispatchMouseEvent", "mouseMoved");
        yield* viewer(6, "Input.dispatchMouseEvent", "mouseWheel");
        expect(led()).toBe(true);
        yield* viewer(7, method, type);
        expect(led()).toBe(false);
      }
    }).pipe(Effect.scoped),
  );

  // regression: #47934 a page script the agent still awaits lost its download to the user
  it.effect("keeps a download with the agent while its slow page script is still running", () =>
    Effect.gen(function* () {
      using now = vi.spyOn(performance, "now").mockReturnValue(10_000);
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      const sent = debuggee.nextSend();
      yield* command(host, 1, "Runtime.evaluate");
      yield* Effect.promise(() => sent);
      now.mockReturnValue(16_000);
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);

      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);
    }),
  );

  it.effect("keeps downloads with the agent after its script returned, until a person acts", () =>
    Effect.gen(function* () {
      let time = 10_000;
      using _now = vi.spyOn(performance, "now").mockImplementation(() => time);
      const host = yield* makeDrawnHost;
      const { webContents } = makeDebuggee().tab;
      const press = (type: string) => webContents.emit("before-mouse-event" as never, {}, { type });
      const debuggee = makeDebuggee({
        answer: (method) => (method === "Input.dispatchMouseEvent" ? undefined : {}),
      });
      const tab = { ...debuggee.tab, webContents };
      host.attach(key, tab);
      const replies = yield* watchReplies(host);
      const run = (method: string, params: Record<string, unknown>) =>
        Effect.gen(function* () {
          const sent = method === "Input.dispatchMouseEvent" ? debuggee.nextSend() : null;
          yield* host.handleCommandLine(
            encodeJson({
              type: "cdp",
              ...key,
              message: encodeJson({ id: 1, method, params, sessionId: "t3-preview-page" }),
            }),
          );
          if (sent) {
            yield* Effect.promise(() => sent);
            // Over a rounded cross-site frame Electron reports the press only after the send returns.
            press("mouseDown");
            debuggee.release();
          }
          yield* Queue.take(replies);
          time += 60_000;
          return host.humanStartedDownload(webContents);
        });
      const script = { expression: "0", awaitPromise: true, returnByValue: true };
      const read = { expression: "0", returnByValue: true };

      expect(yield* run("Runtime.evaluate", read), "the server's own read").toBe(true);
      expect(yield* run("Runtime.evaluate", { ...read, contextId: 7 })).toBe(true);
      expect(yield* run("Runtime.evaluate", script)).toBe(false);
      press("mouseMove");
      expect(host.humanStartedDownload(webContents), "a pointer passing over").toBe(false);
      press("mouseDown");
      expect(host.humanStartedDownload(webContents), "a person's press").toBe(true);

      const agentPress = { type: "mousePressed", x: 1, y: 1 };
      expect(yield* run("Input.dispatchMouseEvent", agentPress)).toBe(false);
      press("mouseDown");
      expect(host.humanStartedDownload(webContents), "a press after the agent's").toBe(true);
      expect(yield* run("Input.dispatchMouseEvent", agentPress)).toBe(false);
      host.personTookPage(webContents);
      expect(host.humanStartedDownload(webContents), "the window's own toolbar").toBe(true);
    }),
  );

  const startNavigation =
    (isSameDocument: boolean) => (debuggee: ReturnType<typeof makeDebuggee>) =>
      debuggee.tab.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument });
  it.effect.each([
    {
      name: "a new document starts loading",
      before: () => {},
      during: startNavigation(false),
      delivered: [],
    },
    {
      name: "the loading document commits",
      before: startNavigation(false),
      during: (debuggee: ReturnType<typeof makeDebuggee>) => debuggee.navigate(),
      delivered: [],
    },
    {
      name: "the page changes its own history",
      before: () => {},
      during: startNavigation(true),
      delivered: ["Input.dispatchMouseEvent"],
    },
  ])(
    "drops a press waiting on host composition only if the guest leaves its document: $name",
    ({ before, during, delivered }) =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const dispatched: Array<string> = [];
        const debuggee = makeDebuggee({
          answer: (method) => {
            if (!method.startsWith("Input.")) return undefined;
            dispatched.push(method);
            return {};
          },
        });
        const started = Promise.withResolvers<void>();
        const finished = Promise.withResolvers<void>();
        Object.assign(debuggee.tab.webContents, {
          hostWebContents: {
            isDestroyed: () => false,
            executeJavaScript: () => {
              started.resolve();
              return finished.promise;
            },
          },
        });
        host.attach(key, debuggee.tab);
        const replies = yield* watchReplies(host);
        before(debuggee);
        const message = {
          id: 1,
          method: "Input.dispatchMouseEvent",
          sessionId: "t3-preview-page",
          params: { type: "mousePressed" },
        };
        yield* host.handleCommandLine(
          encodeJson({ type: "cdp", ...key, message: encodeJson(message) }),
        );
        yield* Effect.promise(() => started.promise);
        during(debuggee);
        finished.resolve();
        expect(yield* Queue.take(replies)).toBe(1);
        expect(dispatched).toEqual(delivered);
      }).pipe(Effect.scoped),
  );

  it.effect("relays no input to a guest while the person at its window annotates it", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      let annotating = true;
      host.attach(key, { ...debuggee.tab, annotating: () => annotating });
      const refusals: Array<number> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "cdp") return;
            const { id } = decodeCdpMessage(event.message);
            const { error } = decodeCdpError(event.message);
            if (id !== undefined && error?.message.includes("annotat")) refusals.push(id);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* settle;

      // A viewer's own session and the page's, as a person and an agent send them.
      yield* raw({
        id: 10,
        method: "Input.dispatchKeyEvent",
        params: { id: 10, type: "rawKeyDown" },
        sessionId: "t3-preview-page-1",
      });
      yield* command(host, 11, "Input.insertText");
      yield* command(host, 12, "Input.dispatchKeyEvent");
      yield* settle;
      expect(debuggee.methods).toEqual([]);
      expect(refusals).toEqual([10, 11, 12]);

      // The page stays readable meanwhile, and input resumes once the annotation ends.
      yield* command(host, 20, "DOM.getDocument");
      yield* settle;
      expect(debuggee.methods).toEqual(["DOM.getDocument"]);
      annotating = false;
      yield* command(host, 21, "Input.insertText");
      yield* settle;
      expect(debuggee.methods).toHaveLength(2);
      expect(refusals).toEqual([10, 11, 12]);
    }).pipe(Effect.scoped),
  );

  it.effect("relays no input that was still waiting when the annotation started", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee({ deferFocus: true });
      let annotating = false;
      host.attach(key, { ...debuggee.tab, annotating: () => annotating });
      const refusals: Array<number> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "cdp") return;
            const { id } = decodeCdpMessage(event.message);
            const { error } = decodeCdpError(event.message);
            if (id !== undefined && error?.message.includes("annotat")) refusals.push(id);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;

      // Waiting for the guest to take focus.
      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* settle;
      expect(debuggee.methods).toEqual([]);
      annotating = true;
      debuggee.settleFocus();
      yield* settle;
      expect(debuggee.methods).toEqual([]);
      expect(refusals).toEqual([1]);

      // Waiting behind an earlier pointer event the guest has not answered.
      annotating = false;
      yield* command(host, 2, "Input.dispatchMouseEvent");
      yield* command(host, 3, "Input.dispatchMouseEvent");
      yield* settle;
      expect(debuggee.sent).toEqual([2]);
      annotating = true;
      debuggee.release();
      yield* settle;
      expect(debuggee.sent).toEqual([2]);
      expect(refusals).toEqual([1, 3]);
    }).pipe(Effect.scoped),
  );

  it.effect("detaches only the tab whose CDP event is too large to relay", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const tabs = [makeDebuggee({ deferFocus: true }), makeDebuggee()];
      const send = vi.spyOn(tabs[0]!.tab.debugger, "sendCommand");
      const keys = [key, { threadId: "thread-2", tabId: "tab-2" }];
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.events.pipe(
        Stream.runForEach((line) =>
          Queue.offer(events, decodeEvent(new TextDecoder().decode(line))),
        ),
        Effect.forkScoped,
      );
      for (const [index, tabKey] of keys.entries()) {
        host.attach(tabKey, tabs[index]!.tab);
        expect(yield* Queue.take(events)).toEqual({ type: "attached", ...tabKey });
        yield* host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...tabKey,
            message: encodeJson({ id: 1, method: "Target.setAutoAttach" }),
          }),
        );
        // The command's reply and the page announcement.
        yield* Queue.takeN(events, 2);
      }

      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 2,
            method: "Target.setAutoAttach",
            params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
            sessionId: "t3-preview-page",
          }),
        }),
      );
      yield* command(host, 3, "Page.startScreencast");
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 4,
            method: "Page.navigate",
            params: { url: "https://example.com" },
          }),
        }),
      );
      tabs[0]!.emit("Runtime.consoleAPICalled", {
        args: Array(2048).fill("x".repeat(40 * 1024)),
      });
      tabs[1]!.emit("Page.loadEventFired", { timestamp: 1 });
      const [detached, next] = yield* Queue.takeN(events, 2);

      const { type, threadId, tabId } = detached!;
      expect({ type, threadId, tabId }).toEqual({ type: "detached", ...key });
      expect(send).toHaveBeenCalledWith("Target.setAutoAttach", {
        autoAttach: false,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
      tabs[0]!.settleFocus();
      yield* settle;
      expect(send).not.toHaveBeenCalledWith("Page.navigate", {
        url: "https://example.com",
      });
      expect(send).toHaveBeenCalledWith("Page.stopScreencast");
      expect(tabs[0]!.focusEmulation).toEqual([true, false]);
      expect(next).toMatchObject({ type: "cdp", ...keys[1] });
      expect(JSON.parse((next as { message: string }).message)).toMatchObject({
        method: "Page.loadEventFired",
      });
    }),
  );

  it.effect(
    "lets a viewer answer the dialog of a reload the page's unsaved-changes guard blocks",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make;
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab);
        const dialogEvents: Array<string> = [];
        yield* host.events.pipe(
          Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (event.type !== "cdp") return;
              const { method, sessionId } = decodeCdpMessage(event.message);
              if (method?.includes("Dialog") && sessionId === "t3-preview-page") {
                dialogEvents.push(method.slice("Page.javascriptDialog".length));
              }
            }),
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        const raw = (message: Record<string, unknown>) =>
          host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
        yield* raw({ id: 1, method: "Target.setAutoAttach", params: {} });
        yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
        yield* settle;
        // A streamed viewer reloads on its own session; the dialog is answered on the page's.
        const reload = (id: number) =>
          raw({ id, method: "Page.reload", params: {}, sessionId: "t3-preview-page-1" });
        const answer = (id: number, accept: boolean) =>
          raw({
            id,
            method: "Page.handleJavaScriptDialog",
            params: { accept },
            sessionId: "t3-preview-page",
          });

        // Electron closes the dialog at once; the server must still see it open.
        yield* reload(10);
        yield* settle;
        expect(debuggee.blockUnload()).toBe(false);
        expect(dialogEvents).toEqual(["Opening"]);

        // Stay: the dialog closes and the page is left alone.
        yield* answer(11, false);
        yield* settle;
        expect(dialogEvents).toEqual(["Opening", "Closed"]);
        expect(debuggee.reloads()).toBe(1);

        // Leave: the reload is sent again and passes the guard without a second dialog.
        yield* reload(20);
        yield* settle;
        expect(debuggee.blockUnload()).toBe(false);
        yield* answer(21, true);
        yield* settle;
        expect(dialogEvents).toEqual(["Opening", "Closed", "Opening", "Closed"]);
        expect(debuggee.reloads()).toBe(3);
        expect(debuggee.blockUnload()).toBe(true);
        expect(dialogEvents).toHaveLength(4);

        // An unload no server command asked for stays blocked, and its dialog closes as before.
        expect(debuggee.blockUnload()).toBe(false);
        expect(dialogEvents.slice(4)).toEqual(["Opening", "Closed"]);
        expect(debuggee.methods).not.toContain("Page.handleJavaScriptDialog");
      }).pipe(Effect.scoped),
  );
});
