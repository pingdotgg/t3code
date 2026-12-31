import { describe, expect, it, vi } from "vite-plus/test";

import {
  createCdpRelayConnection,
  type CdpRelayConnection,
  type CdpRelayTarget,
} from "./CdpRelay.ts";

const makeTarget = (
  send: CdpRelayTarget["send"],
  setDownloadDirectory: CdpRelayTarget["setDownloadDirectory"] = () => {},
  ackScreencastFrame: CdpRelayTarget["ackScreencastFrame"] = () => {},
): CdpRelayTarget => ({
  send,
  targetId: async () => "GUEST-TARGET",
  url: () => "http://localhost:4719/",
  title: () => "Fixture",
  userAgent: () => "Electron",
  setDownloadDirectory,
  isBacklogged: () => false,
  receivesScreencast: () => true,
  ackScreencastFrame,
});

const makeRelay = (target: CdpRelayTarget, write: (raw: string) => void) =>
  createCdpRelayConnection(target, write, () => {});

// Each relay reply resolves after a few microtasks; one macrotask lets them all land.
// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary, not a wait for time
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("CDP relay", () => {
  it("announces only the tab's page, under its real target id", async () => {
    const written: Array<Record<string, unknown>> = [];
    const relay = makeRelay(makeTarget(vi.fn()), (raw) => written.push(JSON.parse(raw)));
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    relay.receive(JSON.stringify({ id: 2, method: "Target.createTarget", params: {} }));
    await settle();
    const attach = written.findIndex((message) => message["id"] === 1);
    expect(written.slice(attach, attach + 2)).toEqual([
      { id: 1, result: {} },
      {
        method: "Target.attachedToTarget",
        params: expect.objectContaining({
          sessionId: "t3-preview-page",
          targetInfo: expect.objectContaining({ targetId: "GUEST-TARGET", type: "page" }),
        }),
      },
    ]);
    expect(written).toContainEqual({
      id: 2,
      error: expect.objectContaining({ message: expect.stringContaining("createTarget") }),
    });
  });

  it("forwards page commands to the tab and lets a slow one finish last", async () => {
    const pending: Array<() => void> = [];
    const send = vi.fn(
      (method: string) =>
        new Promise<unknown>((resolve) => pending.push(() => resolve({ method }))),
    );
    const written: Array<Record<string, unknown>> = [];
    const relay = makeRelay(makeTarget(send), (raw) => written.push(JSON.parse(raw)));
    relay.receive(
      JSON.stringify({ id: 5, method: "Page.captureScreenshot", sessionId: "t3-preview-page" }),
    );
    relay.receive(JSON.stringify({ id: 6, method: "DOM.enable", sessionId: "iframe-session" }));
    pending[1]!();
    await settle();
    expect(written).toEqual([
      { id: 6, result: { method: "DOM.enable" }, sessionId: "iframe-session" },
    ]);
    pending[0]!();
    await settle();
    expect(send).toHaveBeenNthCalledWith(1, "Page.captureScreenshot", {}, undefined, undefined);
    expect(send).toHaveBeenNthCalledWith(2, "DOM.enable", {}, "iframe-session", undefined);
    expect(written.at(-1)).toEqual({
      id: 5,
      result: { method: "Page.captureScreenshot" },
      sessionId: "t3-preview-page",
    });
  });

  it("resumes paused child frames, so cross-site iframes run", async () => {
    const send = vi.fn(async () => ({}));
    const relay = makeRelay(makeTarget(send), () => {});
    relay.receive(
      JSON.stringify({
        id: 1,
        method: "Runtime.runIfWaitingForDebugger",
        sessionId: "t3-preview-page",
      }),
    );
    relay.receive(
      JSON.stringify({
        id: 2,
        method: "Runtime.runIfWaitingForDebugger",
        sessionId: "iframe-session",
      }),
    );
    await settle();
    expect(send.mock.calls).toEqual([
      ["Runtime.runIfWaitingForDebugger", {}, "iframe-session", undefined],
    ]);
  });

  it("routes tab events to the page session once the page is announced", async () => {
    const written: Array<Record<string, unknown>> = [];
    const relay = makeRelay(makeTarget(vi.fn()), (raw) => written.push(JSON.parse(raw)));
    relay.event("Page.loadEventFired", {}, undefined);
    expect(written).toEqual([]);
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    await settle();
    relay.event("Page.loadEventFired", { timestamp: 1 }, "");
    relay.event("Runtime.consoleAPICalled", {}, "iframe-session");
    expect(written.slice(-2)).toEqual([
      { method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "t3-preview-page" },
      { method: "Runtime.consoleAPICalled", params: {}, sessionId: "iframe-session" },
    ]);
  });

  it("bounds diagnostic floods across sessions without delaying control traffic", async () => {
    using now = vi.spyOn(performance, "now").mockReturnValue(0);
    const written: Array<Record<string, unknown>> = [];
    const close = vi.fn();
    const relay = createCdpRelayConnection(
      makeTarget(async () => ({})),
      (raw) => written.push(JSON.parse(raw)),
      close,
    );
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach" }));
    await settle();
    written.length = 0;

    const sessionId = "t3-preview-page";
    const exception = { exceptionDetails: { text: "Uncaught (in promise)" } };
    for (let i = 0; i < 1_000; i++) {
      relay.event("Runtime.exceptionThrown", exception, "");
      relay.event("Runtime.consoleAPICalled", { args: [] }, "worker");
    }
    expect(written).toHaveLength(200);
    expect(written.slice(0, 2)).toEqual([
      { method: "Runtime.exceptionThrown", params: exception, sessionId },
      { method: "Runtime.consoleAPICalled", params: { args: [] }, sessionId: "worker" },
    ]);
    written.length = 0;
    relay.receive(JSON.stringify({ id: 2, method: "Runtime.evaluate", sessionId }));
    relay.event("Runtime.executionContextsCleared", {}, "");
    relay.event("Page.loadEventFired", { timestamp: 1 }, "");
    relay.event("Target.detachedFromTarget", { sessionId: "worker" }, "");
    relay.event("Page.screencastFrame", { sessionId: 7, data: "frame" }, "");
    await settle();
    expect(written.map((message) => message["method"] ?? message["id"])).toEqual([
      "Runtime.executionContextsCleared",
      "Page.loadEventFired",
      "Target.detachedFromTarget",
      "Page.screencastFrame",
      2,
    ]);

    now.mockReturnValue(1_000);
    relay.event("Runtime.exceptionThrown", exception, "");
    expect(written.at(-1)).toEqual({
      method: "Runtime.exceptionThrown",
      params: exception,
      sessionId,
    });

    // Bursts that end, like refreshes that each log a few thousand rows, keep the session.
    for (const time of [1_000, 2_800, 4_600]) {
      now.mockReturnValue(time);
      for (let i = 0; i < 2_001; i++) relay.event("Runtime.consoleAPICalled", { args: [] }, "");
    }
    written.length = 0;
    relay.receive(JSON.stringify({ id: 3, method: "Runtime.evaluate", sessionId }));
    relay.event("Page.loadEventFired", { timestamp: 2 }, "");
    await settle();
    expect(written.map((message) => message["method"] ?? message["id"])).toEqual([
      "Page.loadEventFired",
      3,
    ]);
    expect(close).not.toHaveBeenCalled();

    // A page throwing in a loop for seconds closes the relay so the host can turn Runtime off.
    for (let i = 0; i < 7_500; i++) {
      now.mockReturnValue(5_500 + i * 0.4);
      relay.event("Runtime.exceptionThrown", exception, "");
    }
    expect(close).toHaveBeenCalledOnce();
  });

  it("delivers page events after the frame-tree snapshot only once Playwright has its reply", async () => {
    let answerFrameTree = () => {};
    let relay: CdpRelayConnection | undefined;
    const send = vi.fn<CdpRelayTarget["send"]>((method, _params, _sessionId, _owner, received) => {
      if (method !== "Page.getFrameTree") return Promise.resolve({ method });
      return new Promise((resolve) => {
        answerFrameTree = () => {
          received?.();
          relay!.event("Page.frameNavigated", { frame: { id: "F" } }, "");
          resolve({ frameTree: { frame: { id: "F" } } });
        };
      });
    });
    const written: Array<Record<string, unknown>> = [];
    relay = makeRelay(makeTarget(send), (raw) => written.push(JSON.parse(raw)));
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    await settle();
    const page = (id: number, method: string) =>
      relay!.receive(JSON.stringify({ id, method, sessionId: "t3-preview-page" }));
    page(2, "Page.getFrameTree");
    page(3, "Runtime.enable");
    page(4, "Inspector.enable");
    await settle();
    // Crash detection stays live; other page commands wait for the snapshot reply.
    expect(send.mock.calls.map(([method]) => method)).toEqual([
      "Page.getFrameTree",
      "Inspector.enable",
    ]);
    written.length = 0;
    answerFrameTree();
    await settle();
    expect(written.slice(0, 2)).toEqual([
      { id: 2, result: { frameTree: { frame: { id: "F" } } }, sessionId: "t3-preview-page" },
      {
        method: "Page.frameNavigated",
        params: { frame: { id: "F" } },
        sessionId: "t3-preview-page",
      },
    ]);
    expect(send.mock.calls.map(([method]) => method)).toContain("Runtime.enable");
  });
});

describe("CDP relay extra sessions", () => {
  it("gives a second page session the page's commands and events", async () => {
    const send = vi.fn<CdpRelayTarget["send"]>(async () => ({}));
    const written: Array<Record<string, unknown>> = [];
    const nativeAcks: Array<number> = [];
    const relay = makeRelay(
      makeTarget(send, undefined, (frameId) => nativeAcks.push(frameId)),
      (raw) => written.push(JSON.parse(raw)),
    );
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    relay.receive(JSON.stringify({ id: 2, method: "Target.attachToBrowserTarget" }));
    await settle();
    const browserSession = (written.find((m) => m["id"] === 2)!["result"] as { sessionId: string })
      .sessionId;
    relay.receive(
      JSON.stringify({
        id: 3,
        method: "Target.attachToTarget",
        params: { targetId: "GUEST-TARGET", flatten: true },
        sessionId: browserSession,
      }),
    );
    relay.receive(
      JSON.stringify({
        id: 4,
        method: "Target.attachToTarget",
        params: { targetId: "SOMETHING-ELSE" },
        sessionId: browserSession,
      }),
    );
    await settle();
    const extra = (written.find((m) => m["id"] === 3)!["result"] as { sessionId: string })
      .sessionId;
    expect(written.find((m) => m["id"] === 4)).toHaveProperty("error");
    relay.receive(JSON.stringify({ id: 5, method: "Page.startScreencast", sessionId: extra }));
    await settle();
    expect(send).toHaveBeenLastCalledWith("Page.startScreencast", {}, undefined, extra);
    written.length = 0;
    const frame = (frameId: number) =>
      relay.event("Page.screencastFrame", { data: "x", sessionId: frameId }, undefined);
    const ack = (sessionId: string, frameId: number) =>
      relay.receive(
        JSON.stringify({
          id: 6,
          method: "Page.screencastFrameAck",
          params: { sessionId: frameId },
          sessionId,
        }),
      );
    const delivered = () => {
      const frames = written
        .filter((m) => m["method"])
        .map((m) => [m["sessionId"], (m["params"] as { sessionId?: number }).sessionId]);
      written.length = 0;
      return frames;
    };
    frame(1);
    expect(delivered()).toEqual([
      ["t3-preview-page", 1],
      [extra, 1],
    ]);
    // A session that has not acknowledged its frame gets only the newest one, on its ack.
    for (let i = 2; i < 100; i++) frame(i);
    expect(delivered()).toEqual([]);
    // Frames every session is busy for stay unacknowledged, so Chromium pauses at its in-flight limit.
    expect(nativeAcks).toEqual([1]);
    ack(extra, 1);
    await settle();
    expect(delivered()).toEqual([[extra, 99]]);
    // Each consumer ack lets Chromium send one more frame.
    expect(nativeAcks).toEqual([1, 2]);
    ack(extra, 99);
    await settle();
    expect(delivered()).toEqual([]);
    expect(nativeAcks).toEqual([1, 2, 3]);
    frame(100);
    expect(delivered()).toEqual([[extra, 100]]);
    ack(extra, 99);
    await settle();
    frame(101);
    expect(delivered()).toEqual([]);
    expect(send.mock.calls.some(([method]) => method === "Page.screencastFrameAck")).toBe(false);
    // A restart keeps the unacknowledged frame's slot until its own acknowledgement.
    relay.receive(JSON.stringify({ id: 7, method: "Page.stopScreencast", sessionId: extra }));
    relay.receive(JSON.stringify({ id: 8, method: "Page.startScreencast", sessionId: extra }));
    await settle();
    delivered();
    frame(102);
    expect(delivered()).toEqual([]);
    ack(extra, 100);
    await settle();
    expect(delivered()).toEqual([[extra, 102]]);
    // Other events still reach a session while its frame is unacknowledged.
    relay.event("Page.loadEventFired", { timestamp: 1 }, undefined);
    expect(delivered().map(([session]) => session)).toEqual(["t3-preview-page", extra]);
    // Playwright frees a detached session on the event, which Chromium sends once and first.
    for (const id of [9, 10])
      relay.receive(
        JSON.stringify({
          id,
          method: "Target.detachFromTarget",
          params: { sessionId: extra },
          sessionId: browserSession,
        }),
      );
    await settle();
    expect(written).toEqual([
      {
        method: "Target.detachedFromTarget",
        params: { sessionId: extra },
        sessionId: browserSession,
      },
      { id: 9, result: {}, sessionId: browserSession },
      { id: 10, result: {}, sessionId: browserSession },
    ]);
  });
});

describe("CDP relay downloads", () => {
  it("captures preview downloads without changing the default browser context", async () => {
    const send = vi.fn(async () => ({}));
    const directories: Array<string | null> = [];
    const written: Array<Record<string, unknown>> = [];
    const relay = makeRelay(
      makeTarget(send, (directory) => directories.push(directory)),
      (raw) => written.push(JSON.parse(raw)),
    );
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    relay.receive(
      JSON.stringify({
        id: 2,
        method: "Browser.setDownloadBehavior",
        params: {
          behavior: "allowAndName",
          browserContextId: "t3-preview",
          downloadPath: "/srv/artifacts",
          eventsEnabled: true,
        },
      }),
    );
    await settle();
    expect(directories).toEqual(["/srv/artifacts"]);
    expect(send.mock.calls).toEqual([
      ["Page.setDownloadBehavior", { behavior: "default" }, undefined],
    ]);
    written.length = 0;
    relay.event("Page.downloadWillBegin", { guid: "g1", suggestedFilename: "r.csv" }, "");
    relay.event("Page.downloadProgress", { guid: "g1", state: "completed" }, "");
    expect(written).toEqual([
      { method: "Browser.downloadWillBegin", params: { guid: "g1", suggestedFilename: "r.csv" } },
      { method: "Browser.downloadProgress", params: { guid: "g1", state: "completed" } },
    ]);
  });
});

describe("CDP relay payload budget", () => {
  // 2,048 references to one 40 KiB string: about 80 MiB once serialized, little memory here.
  const oversized = Array(2048).fill("x".repeat(40 * 1024));

  it("fails only an oversized reply and still returns a large screenshot", async () => {
    const screenshot = "A".repeat(16 * 1024 * 1024);
    const send = vi.fn(async (method: string) =>
      method === "DOM.getDocument" ? { nodes: oversized } : { data: screenshot },
    );
    const written: Array<Record<string, unknown>> = [];
    const relay = makeRelay(makeTarget(send), (raw) => written.push(JSON.parse(raw)));
    relay.receive(
      JSON.stringify({ id: 1, method: "DOM.getDocument", sessionId: "t3-preview-page" }),
    );
    relay.receive(
      JSON.stringify({ id: 2, method: "Page.captureScreenshot", sessionId: "t3-preview-page" }),
    );
    await settle();

    const replies = written.map(({ id, error, result }) => ({
      id,
      error,
      size: (result as { data?: string } | undefined)?.data?.length,
    }));
    expect(replies).toEqual([
      { id: 1, error: { code: -32000, message: "CDP payload too large" }, size: undefined },
      { id: 2, error: undefined, size: screenshot.length },
    ]);
  });

  it("bounds large diagnostics even when there are few of them", async () => {
    using _now = vi.spyOn(performance, "now").mockReturnValue(0);
    const written: Array<Record<string, unknown>> = [];
    const relay = makeRelay(makeTarget(vi.fn()), (raw) => written.push(JSON.parse(raw)));
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach" }));
    await settle();
    written.length = 0;

    const params = { args: [{ value: "x".repeat(600 * 1024) }] };
    relay.event("Runtime.consoleAPICalled", params, "");
    relay.event("Runtime.consoleAPICalled", params, "");
    relay.event("Page.loadEventFired", {}, "");
    expect(written.map((message) => message["method"])).toEqual([
      "Runtime.consoleAPICalled",
      "Page.loadEventFired",
    ]);
  });

  it.each([{ args: oversized }])(
    "closes instead of dropping an oversized event (%#)",
    async ({ args }) => {
      const written: Array<Record<string, unknown>> = [];
      const close = vi.fn();
      const relay = createCdpRelayConnection(
        makeTarget(vi.fn()),
        (raw) => written.push(JSON.parse(raw)),
        close,
      );
      relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
      await settle();
      written.length = 0;

      relay.event("Runtime.consoleAPICalled", { args }, "");
      relay.event("Page.loadEventFired", { timestamp: 1 }, "");

      relay.receive(JSON.stringify({ id: 2, method: "Target.setAutoAttach" }));
      expect(close).toHaveBeenCalledOnce();
      expect(written.map((message) => message["method"])).toEqual([]);
    },
  );
});

describe("CDP relay reconnects", () => {
  it("reports the page's default execution context to every connection", async () => {
    // Electron keeps one debugger attached, so Runtime stays enabled after a client drops,
    // and the native Runtime.enable announces contexts again only after Runtime.disable.
    let runtimeEnabled = false;
    let current: CdpRelayConnection | undefined;
    const context = {
      context: { id: 1, origin: "null", name: "", auxData: { isDefault: true, frameId: "F" } },
    };
    const send = vi.fn(async (method: string) => {
      if (method === "Runtime.disable") runtimeEnabled = false;
      if (method === "Runtime.enable" && !runtimeEnabled) {
        runtimeEnabled = true;
        current!.event("Runtime.executionContextCreated", context, "");
      }
      return {};
    });
    const connect = async () => {
      const written: Array<Record<string, unknown>> = [];
      current = makeRelay(makeTarget(send), (raw) => written.push(JSON.parse(raw)));
      current.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
      await settle();
      current.receive(
        JSON.stringify({ id: 2, method: "Runtime.enable", sessionId: "t3-preview-page" }),
      );
      await settle();
      return written.filter((m) => m["method"] === "Runtime.executionContextCreated");
    };
    const expected = [
      {
        method: "Runtime.executionContextCreated",
        params: context,
        sessionId: "t3-preview-page",
      },
    ];
    expect(await connect()).toEqual(expected);
    expect(await connect()).toEqual(expected);
  });

  it("skips Network and Runtime events for extra page sessions that never enabled those domains", async () => {
    const written: Array<Record<string, unknown>> = [];
    const send = vi.fn(async () => ({}));
    const relay = makeRelay(makeTarget(send), (raw) => written.push(JSON.parse(raw)));
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    relay.receive(
      JSON.stringify({
        id: 2,
        method: "Target.attachToTarget",
        params: { targetId: "GUEST-TARGET" },
      }),
    );
    relay.receive(
      JSON.stringify({
        id: 3,
        method: "Target.attachToTarget",
        params: { targetId: "GUEST-TARGET" },
      }),
    );
    await settle();
    const extraA = written.find((m) => m["id"] === 2)?.["result"] as { sessionId: string };
    const extraB = written.find((m) => m["id"] === 3)?.["result"] as { sessionId: string };
    relay.receive(JSON.stringify({ id: 4, method: "Network.enable", sessionId: extraA.sessionId }));
    await settle();
    written.length = 0;

    relay.event("Network.requestWillBeSent", { requestId: "r1" }, "");
    relay.event("Runtime.consoleAPICalled", { args: [] }, "");
    relay.event("Page.loadEventFired", { timestamp: 1 }, "");

    const bySession = (method: string) =>
      written.filter((m) => m["method"] === method).map((m) => m["sessionId"]);
    expect(bySession("Network.requestWillBeSent")).toEqual(["t3-preview-page", extraA.sessionId]);
    expect(bySession("Runtime.consoleAPICalled")).toEqual(["t3-preview-page"]);
    expect(bySession("Page.loadEventFired")).toEqual([
      "t3-preview-page",
      extraA.sessionId,
      extraB.sessionId,
    ]);
  });

  it("sends a binding's calls only to the page sessions that added it", async () => {
    const written: Array<Record<string, unknown>> = [];
    const send = vi.fn(async () => ({}));
    const relay = makeRelay(makeTarget(send), (raw) => written.push(JSON.parse(raw)));
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    relay.receive(
      JSON.stringify({
        id: 2,
        method: "Target.attachToTarget",
        params: { targetId: "GUEST-TARGET" },
      }),
    );
    await settle();
    const extra = written.find((m) => m["id"] === 2)?.["result"] as { sessionId: string };
    const addBinding = (id: number, name: string, sessionId: string) =>
      relay.receive(
        JSON.stringify({ id, method: "Runtime.addBinding", params: { name }, sessionId }),
      );
    addBinding(3, "pageBinding", "t3-preview-page");
    addBinding(4, "extraBinding", extra.sessionId);
    await settle();
    written.length = 0;

    relay.event("Runtime.bindingCalled", { name: "extraBinding", payload: "" }, "");
    relay.event("Runtime.bindingCalled", { name: "pageBinding", payload: "" }, "");
    relay.event("Runtime.bindingCalled", { name: "unknown", payload: "" }, "");

    expect(written.map((m) => [(m["params"] as { name: string }).name, m["sessionId"]])).toEqual([
      ["extraBinding", extra.sessionId],
      ["pageBinding", "t3-preview-page"],
    ]);
  });
});
