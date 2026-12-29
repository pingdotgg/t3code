import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { StudioAutomationRequest } from "@t3tools/contracts/studio";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  dispatchStudioAutomationRequest,
  type StudioAutomationWindow,
  type StudioWindowTab,
} from "./studioAutomationDispatch";
import type { StudioFrameGrid } from "./studioAgentCursor.logic";
import { BEFORE_BUDGET_MS, createStudioAgentCursorCaptures } from "./studioAgentCursorCapture";
import {
  studioAgentCallActive,
  type StudioConnectionEntry,
  type StudioFrameStatus,
} from "./studioConnections";
import type { StudioHostConnection } from "./studioHost";

const ENV = "env-a" as EnvironmentId;
const OTHER_ENV = "env-b" as EnvironmentId;
const ref = (threadId: string, environmentId = ENV): ScopedThreadRef => ({
  environmentId,
  threadId: threadId as ThreadId,
});

const status = (overrides: Partial<StudioFrameStatus> = {}): StudioFrameStatus => ({
  appId: "photocraft",
  documentPath: null,
  dirty: false,
  files: true,
  api: false,
  ...overrides,
});

const connection = (request: StudioHostConnection["request"] = async () => null) =>
  ({
    open: () => {},
    saved: () => {},
    signIn: () => {},
    request,
    dispose: () => {},
  }) satisfies StudioHostConnection;

/** A thread's own Studio tab in these fakes. */
const tabScope = (thread: ScopedThreadRef) => `${scopedThreadKey(thread)}::studio:tab`;

const ownTab = (threadId: string, sharedWith: readonly string[] = []): StudioWindowTab => ({
  scope: tabScope(ref(threadId)),
  tabId: "studio:tab",
  owner: ref(threadId),
  sharedWith,
});

function fakeWindow(
  options: {
    tabs?: ReadonlyArray<StudioWindowTab>;
    saveFile?: StudioAutomationWindow["saveFile"];
    readFile?: StudioAutomationWindow["readFile"];
    hidden?: boolean;
  } = {},
) {
  const entries = new Map<string, StudioConnectionEntry>();
  /** Scopes held awake right now, one entry per hold. */
  const awake: string[] = [];
  const listeners = new Set<() => void>();
  const calls: Array<[string, ...unknown[]]> = [];
  let tabs = options.tabs ?? [];
  const win: StudioAutomationWindow = {
    environmentId: ENV,
    entries: () => entries,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    focused: () => true,
    hidden: () => options.hidden === true,
    keepAwake: (scope) => {
      awake.push(scope);
      return () => awake.splice(awake.indexOf(scope), 1);
    },
    tabs: () => tabs,
    workspaceRoot: (thread) => (thread.threadId === "t-root" ? null : `/ws/${thread.threadId}`),
    selectApp: (...args) => calls.push(["selectApp", ...args]),
    openDocument: (...args) => calls.push(["openDocument", ...args]),
    studioTabScope: (thread, _appId, owned) =>
      tabs.find(
        (tab) =>
          tab.owner.threadId === thread.threadId ||
          (owned !== true && tab.sharedWith.includes(thread.threadId)),
      )?.scope ?? null,
    newStudioTabScope: (thread) => `${scopedThreadKey(thread)}::studio:new`,
    showStudio: (...args) => calls.push(["showStudio", ...args]),
    agentCursor: () => null,
    saveFile: options.saveFile ?? (async () => ({ status: "saved" })),
    readFile:
      options.readFile ??
      (async (_scope, file) =>
        new TextEncoder().encode("relativePath" in file ? file.relativePath : file.name).buffer),
  };
  const register = (scope: string, entry: StudioConnectionEntry) => {
    entries.set(scope, entry);
    for (const listener of listeners) listener();
  };
  const setTabs = (next: ReadonlyArray<StudioWindowTab>) => {
    tabs = next;
  };
  return { win, entries, register, calls, listeners, setTabs, awake };
}

const request = (overrides: Partial<StudioAutomationRequest>): StudioAutomationRequest => ({
  requestId: "r1",
  operation: "status",
  threadId: "t1",
  timeoutMs: 5_000,
  ...overrides,
});

afterEach(() => {
  vi.useRealTimers();
});

describe("studio tab ownership", () => {
  it("never reaches another thread's unshared tab, and opens the caller's own instead", async () => {
    vi.useFakeTimers();
    const { win, register, calls } = fakeWindow({ tabs: [ownTab("t2")] });
    const call = vi.fn(async () => "t2's document");
    register(tabScope(ref("t2")), { connection: connection(call), status: status({ api: true }) });

    await expect(
      dispatchStudioAutomationRequest(win, request({ operation: "request", method: "read" })),
    ).resolves.toEqual({
      ok: false,
      error: "This thread has no Studio tab open in this Hub window. Call studio_open_app first.",
    });
    await expect(dispatchStudioAutomationRequest(win, request({}))).resolves.toEqual({
      ok: true,
      result: { focused: true, tabs: [] },
    });
    const pending = dispatchStudioAutomationRequest(
      win,
      request({ operation: "open", appId: "photocraft", timeoutMs: 1_000 }),
    );
    const added = `${scopedThreadKey(ref("t1"))}::studio:new`;
    expect(calls).toEqual([
      ["selectApp", added, "photocraft"],
      ["showStudio", ref("t1"), added],
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(call).not.toHaveBeenCalled();
  });

  it("lets both threads drive a shared tab until sharing stops", async () => {
    const shared = ownTab("t1", ["t2"]);
    const { win, register, setTabs } = fakeWindow({ tabs: [shared] });
    const call = vi.fn(async (method: string) => ({ done: method }));
    register(shared.scope, { connection: connection(call), status: status({ api: true }) });

    for (const threadId of ["t1", "t2"]) {
      await expect(
        dispatchStudioAutomationRequest(
          win,
          request({ operation: "request", threadId, method: "engine.commands" }),
        ),
      ).resolves.toEqual({ ok: true, result: { done: "engine.commands" } });
    }
    await expect(
      dispatchStudioAutomationRequest(win, request({ threadId: "t2" })),
    ).resolves.toEqual({
      ok: true,
      result: {
        focused: true,
        tabs: [
          {
            tabId: "studio:tab",
            ownerThreadId: "t1",
            sharedWith: ["t2"],
            ...status({ api: true }),
          },
        ],
      },
    });

    setTabs([{ ...shared, sharedWith: [] }]);
    await expect(
      dispatchStudioAutomationRequest(
        win,
        request({ operation: "request", threadId: "t2", method: "engine.commands" }),
      ),
    ).resolves.toMatchObject({ ok: false });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("opens a new document in the caller's own tab, never in a tab shared with it", async () => {
    vi.useFakeTimers();
    const shared = ownTab("t1", ["t2"]);
    const { win, calls } = fakeWindow({ tabs: [shared] });
    const pending = dispatchStudioAutomationRequest(
      win,
      request({ operation: "open", threadId: "t2", path: "a.png", timeoutMs: 1_000 }),
    );
    const added = `${scopedThreadKey(ref("t2"))}::studio:new`;
    expect(calls.map(([name, scope]) => [name, scope])).toEqual([
      ["selectApp", added],
      ["openDocument", added],
      ["showStudio", ref("t2")],
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
  });

  it("refuses a caller with no thread", async () => {
    const { win, calls } = fakeWindow({ tabs: [ownTab("t1")] });
    for (const operation of ["open", "request"] as const) {
      const answer = await dispatchStudioAutomationRequest(
        win,
        request({ operation, threadId: null, appId: "photocraft", method: "x" }),
      );
      expect(answer.ok).toBe(false);
    }
    expect(calls).toEqual([]);
  });
});

describe("agent calls", () => {
  it("marks the tab as in an agent's call until shortly after the app answers", async () => {
    vi.useFakeTimers();
    // A thread no other test drives, so no earlier call's grace is still running.
    const scope = tabScope(ref("t-agent"));
    let answer = (_value: unknown) => {};
    const { win, register } = fakeWindow({ tabs: [ownTab("t-agent")] });
    register(scope, {
      connection: connection(() => new Promise((resolve) => (answer = resolve))),
      status: status({ appId: "filmcraft", api: true }),
    });
    expect(studioAgentCallActive(scope)).toBe(false);
    const call = dispatchStudioAutomationRequest(
      win,
      request({ operation: "request", threadId: "t-agent", method: "engine.execute", params: {} }),
    );
    await vi.waitFor(() => expect(studioAgentCallActive(scope)).toBe(true));
    answer({ ok: true });
    await call;
    // An app hands over what a command wrote at its next frame, after it answered.
    expect(studioAgentCallActive(scope)).toBe(true);
    vi.advanceTimersByTime(5_000);
    expect(studioAgentCallActive(scope)).toBe(false);
  });
});

describe("import into the open document", () => {
  const soundcraft = (overrides: Partial<StudioFrameStatus> = {}) =>
    status({ appId: "soundcraft", documentPath: "song.scraft", api: true, ...overrides });
  const importing = (threadId: string, path: string) =>
    request({ operation: "open", threadId, appId: "soundcraft", path, import: true });
  const host = () => ({ ...connection(), open: vi.fn<StudioHostConnection["open"]>() });

  it("adds the file to the caller's open document, never replacing it, even with unsaved changes", async () => {
    const readFile = vi.fn<StudioAutomationWindow["readFile"]>(async () => new ArrayBuffer(4));
    const { win, register, calls } = fakeWindow({ tabs: [ownTab("t1")], readFile });
    const app = host();
    const tab = soundcraft({ dirty: true });
    register(tabScope(ref("t1")), { connection: app, status: tab });
    await expect(
      dispatchStudioAutomationRequest(win, importing("t1", "samples/kick.wav")),
    ).resolves.toEqual({
      ok: true,
      result: { tabId: "studio:tab", ownerThreadId: "t1", sharedWith: [], ...tab },
    });
    expect(readFile).toHaveBeenCalledWith(
      tabScope(ref("t1")),
      expect.objectContaining({ cwd: "/ws/t1", relativePath: "samples/kick.wav" }),
    );
    expect(app.open).toHaveBeenCalledWith("kick.wav", expect.any(ArrayBuffer));
    // No new document, app switch, or new tab.
    expect(calls).toEqual([]);
  });

  it("imports into a tab shared with the caller, from the caller's own workspace", async () => {
    const readFile = vi.fn<StudioAutomationWindow["readFile"]>(async () => new ArrayBuffer(4));
    const shared = ownTab("t1", ["t2"]);
    const { win, register } = fakeWindow({ tabs: [shared], readFile });
    const app = host();
    register(shared.scope, { connection: app, status: soundcraft() });
    await expect(
      dispatchStudioAutomationRequest(win, importing("t2", "kick.wav")),
    ).resolves.toMatchObject({ ok: true });
    expect(readFile.mock.calls[0]?.[1]).toMatchObject({ cwd: "/ws/t2" });
    expect(app.open).toHaveBeenCalledOnce();
  });

  it("adds a file once per import key, even when the retry arrives while the first still runs", async () => {
    let finishRead = () => {};
    const readFile = vi
      .fn<StudioAutomationWindow["readFile"]>(async () => new ArrayBuffer(4))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRead = () => resolve(new ArrayBuffer(4));
          }),
      );
    const { win, register } = fakeWindow({ tabs: [ownTab("t1")], readFile });
    const app = host();
    register(tabScope(ref("t1")), { connection: app, status: soundcraft() });
    const keyed = { ...importing("t1", "samples/kick.wav"), importKey: "kick-1" };
    const first = dispatchStudioAutomationRequest(win, keyed);
    const retry = dispatchStudioAutomationRequest(win, { ...keyed, requestId: "r2" });
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));
    finishRead();
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(retry).resolves.toMatchObject({ ok: true });
    await expect(
      dispatchStudioAutomationRequest(win, { ...keyed, requestId: "r3" }),
    ).resolves.toMatchObject({ ok: true });
    expect(app.open).toHaveBeenCalledTimes(1);
    // Another key, or another thread's same key, is another import.
    await dispatchStudioAutomationRequest(win, { ...keyed, importKey: "kick-2" });
    expect(app.open).toHaveBeenCalledTimes(2);
  });

  it("refuses a file the app can't import, without reading it", async () => {
    const readFile = vi.fn<StudioAutomationWindow["readFile"]>();
    const { win, register } = fakeWindow({ tabs: [ownTab("t1")], readFile });
    const app = host();
    register(tabScope(ref("t1")), { connection: app, status: soundcraft() });
    const answer = await dispatchStudioAutomationRequest(win, importing("t1", "other.scraft"));
    expect(answer).toEqual({
      ok: false,
      error:
        "SoundCraft can't import .scraft files into an open document. Leave import off to open it in place of the document.",
    });
    expect(readFile).not.toHaveBeenCalled();
    expect(app.open).not.toHaveBeenCalled();
  });

  it("needs the caller's tab already showing the app, and never opens one or uses another thread's", async () => {
    const readFile = vi.fn<StudioAutomationWindow["readFile"]>();
    const { win, register, calls } = fakeWindow({ tabs: [ownTab("t1"), ownTab("t2")], readFile });
    const other = host();
    const own = host();
    register(tabScope(ref("t1")), { connection: own, status: status({ appId: "vectorcraft" }) });
    register(tabScope(ref("t2")), { connection: other, status: soundcraft() });
    const error =
      "This thread has no SoundCraft tab open to import into. Call studio_open_app with appId soundcraft first, then import.";
    await expect(
      dispatchStudioAutomationRequest(win, importing("t1", "kick.wav")),
    ).resolves.toEqual({
      ok: false,
      error,
    });
    await expect(
      dispatchStudioAutomationRequest(win, importing("t3", "kick.wav")),
    ).resolves.toEqual({
      ok: false,
      error,
    });
    expect(other.open).not.toHaveBeenCalled();
    expect(own.open).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

describe("import a chat attachment into the open document", () => {
  const attachment = { id: "t1-00000000-0000-4000-8000-000000000001-wav", name: "song.wav" };
  const importing = (threadId: string, file = attachment) =>
    request({ operation: "open", threadId, appId: "soundcraft", import: true, attachment: file });
  const host = () => ({ ...connection(), open: vi.fn<StudioHostConnection["open"]>() });
  const soundcraft = status({ appId: "soundcraft", documentPath: "song.scraft", api: true });

  it("reads the attachment the server named and adds it under its name, without a workspace", async () => {
    const readFile = vi.fn<StudioAutomationWindow["readFile"]>(async () => new ArrayBuffer(4));
    // t-root's workspace is unknown: an attachment doesn't need one.
    const { win, register, calls } = fakeWindow({ tabs: [ownTab("t-root")], readFile });
    const app = host();
    register(tabScope(ref("t-root")), { connection: app, status: soundcraft });
    await expect(dispatchStudioAutomationRequest(win, importing("t-root"))).resolves.toMatchObject({
      ok: true,
      result: { tabId: "studio:tab", appId: "soundcraft" },
    });
    expect(readFile).toHaveBeenCalledWith(
      tabScope(ref("t-root")),
      expect.objectContaining({ attachmentId: attachment.id, name: "song.wav" }),
    );
    expect(app.open).toHaveBeenCalledWith("song.wav", expect.any(ArrayBuffer));
    expect(calls).toEqual([]);
  });

  it("refuses an attachment the app can't import, without reading it", async () => {
    const readFile = vi.fn<StudioAutomationWindow["readFile"]>();
    const { win, register } = fakeWindow({ tabs: [ownTab("t1")], readFile });
    const app = host();
    register(tabScope(ref("t1")), { connection: app, status: soundcraft });
    const answer = await dispatchStudioAutomationRequest(
      win,
      importing("t1", { id: "t1-00000000-0000-4000-8000-000000000002-png", name: "cover.png" }),
    );
    expect(answer).toEqual({
      ok: false,
      error:
        "SoundCraft can't import .png files into an open document. Leave import off to open it in place of the document.",
    });
    expect(readFile).not.toHaveBeenCalled();
    expect(app.open).not.toHaveBeenCalled();
  });

  it("fails cleanly when the attachment's URL is refused, adding nothing", async () => {
    const readFile = vi.fn<StudioAutomationWindow["readFile"]>(async () => {
      throw new Error("Invalid or expired asset URL.");
    });
    const { win, register } = fakeWindow({ tabs: [ownTab("t1")], readFile });
    const app = host();
    register(tabScope(ref("t1")), { connection: app, status: soundcraft });
    await expect(dispatchStudioAutomationRequest(win, importing("t1"))).resolves.toEqual({
      ok: false,
      error: "Couldn't read song.wav: Invalid or expired asset URL.",
    });
    expect(app.open).not.toHaveBeenCalled();
  });
});

describe("import an instrument pack into the open document", () => {
  const pack = {
    id: "tiny-font",
    name: "tiny-font.sf2",
    path: "/api/studio/packs/tiny-font/1.0/tiny-font.sf2",
  };
  const importing = (threadId: string, file = pack) =>
    request({ operation: "open", threadId, appId: "soundcraft", import: true, pack: file });
  const host = () => ({ ...connection(), open: vi.fn<StudioHostConnection["open"]>() });
  const soundcraft = status({ appId: "soundcraft", dirty: true, api: true });

  it("fetches the pack from the pack route and adds it to the caller's own tab only", async () => {
    const readFile = vi.fn<StudioAutomationWindow["readFile"]>(async () => new ArrayBuffer(4));
    const { win, register, calls } = fakeWindow({ tabs: [ownTab("t1"), ownTab("t2")], readFile });
    const mine = host();
    const theirs = host();
    register(tabScope(ref("t1")), { connection: mine, status: soundcraft });
    register(tabScope(ref("t2")), { connection: theirs, status: soundcraft });

    await expect(dispatchStudioAutomationRequest(win, importing("t1"))).resolves.toMatchObject({
      ok: true,
      result: { tabId: "studio:tab", ownerThreadId: "t1", appId: "soundcraft" },
    });
    expect(readFile).toHaveBeenCalledWith(
      tabScope(ref("t1")),
      expect.objectContaining({ packPath: pack.path, name: "tiny-font.sf2" }),
    );
    expect(mine.open).toHaveBeenCalledWith("tiny-font.sf2", expect.any(ArrayBuffer));
    expect(theirs.open).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("refuses a pack from anywhere but the pack route, and pack types by other routes", async () => {
    const readFile = vi.fn<StudioAutomationWindow["readFile"]>();
    const { win, register } = fakeWindow({ tabs: [ownTab("t1")], readFile });
    const app = host();
    register(tabScope(ref("t1")), { connection: app, status: soundcraft });

    for (const path of ["//evil.test/tiny-font.sf2", "/api/assets/tiny-font.sf2"]) {
      const answer = await dispatchStudioAutomationRequest(win, importing("t1", { ...pack, path }));
      expect(answer.ok).toBe(false);
    }
    // A workspace .sf2 is no verified pack: it goes nowhere near the app's host open.
    const fromWorkspace = await dispatchStudioAutomationRequest(
      win,
      request({
        operation: "open",
        threadId: "t1",
        appId: "soundcraft",
        import: true,
        path: "a.sf2",
      }),
    );
    expect(fromWorkspace.ok).toBe(false);
    expect(readFile).not.toHaveBeenCalled();
    expect(app.open).not.toHaveBeenCalled();
  });
});

describe("dispatchStudioAutomationRequest", () => {
  it("reports no tabs, focused, when the thread has none running", async () => {
    const { win } = fakeWindow();
    await expect(dispatchStudioAutomationRequest(win, request({}))).resolves.toEqual({
      ok: true,
      result: { focused: true, tabs: [] },
    });
  });

  it("opens a document in the thread's tab and waits for the app", async () => {
    vi.useFakeTimers();
    const thread = ref("t1");
    const { win, register, calls, listeners } = fakeWindow({ tabs: [ownTab("t1")] });
    const pending = dispatchStudioAutomationRequest(
      win,
      request({ operation: "open", path: "art/logo.svg" }),
    );
    expect(calls).toEqual([
      ["selectApp", tabScope(thread), "vectorcraft"],
      [
        "openDocument",
        tabScope(thread),
        "vectorcraft",
        { environmentId: ENV, cwd: "/ws/t1", relativePath: "art/logo.svg" },
      ],
      ["showStudio", thread, tabScope(thread)],
    ]);
    // A stale app does not count; the requested one with its bridge does.
    register(tabScope(thread), { connection: connection(), status: status() });
    const ready = status({ appId: "vectorcraft", documentPath: "art/logo.svg" });
    register(tabScope(thread), { connection: connection(), status: ready });
    await expect(pending).resolves.toEqual({
      ok: true,
      result: { tabId: "studio:tab", ownerThreadId: "t1", sharedWith: [], ...ready },
    });
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for the page API that starts after the app's file bridge", async () => {
    const { win, register } = fakeWindow({ tabs: [ownTab("t1")] });
    const pending = dispatchStudioAutomationRequest(
      win,
      request({ operation: "open", appId: "vectorcraft" }),
    );
    const bridged = status({ appId: "vectorcraft" });
    register(tabScope(ref("t1")), { connection: connection(), status: bridged, apiSettled: false });
    await Promise.resolve();
    await Promise.resolve();
    const started = { ...bridged, api: true };
    register(tabScope(ref("t1")), { connection: connection(), status: started, apiSettled: true });
    await expect(pending).resolves.toMatchObject({ ok: true, result: started });
  });

  it("never replaces a document with unsaved changes", async () => {
    const { win, register, calls } = fakeWindow({ tabs: [ownTab("t1")] });
    register(tabScope(ref("t1")), {
      connection: connection(),
      status: status({ appId: "vectorcraft", documentPath: "art/a.svg", dirty: true }),
    });
    const answer = await dispatchStudioAutomationRequest(
      win,
      request({ operation: "open", path: "art/logo.svg" }),
    );
    expect(answer).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  it("refuses a path when the thread's workspace is unknown", async () => {
    const { win, calls } = fakeWindow();
    await expect(
      dispatchStudioAutomationRequest(
        win,
        request({ operation: "open", threadId: "t-root", path: "a.png" }),
      ),
    ).resolves.toEqual({
      ok: false,
      error: "This Hub window can't find the thread's workspace to open a.png.",
    });
    expect(calls).toEqual([]);
  });

  it("fails at the deadline when the app never loads", async () => {
    vi.useFakeTimers();
    const { win } = fakeWindow({ tabs: [ownTab("t1")] });
    const pending = dispatchStudioAutomationRequest(
      win,
      request({ operation: "open", appId: "soundcraft", timeoutMs: 2_000 }),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toEqual({
      ok: false,
      error: "SoundCraft didn't open in this Hub window within 2s.",
    });
  });

  it("refuses a path outside the project without touching the window", async () => {
    for (const path of ["/etc/a.png", "\\\\host\\a.png", "~/a.png", "D:\\a.png", "a/../../b.png"]) {
      const { win, calls } = fakeWindow();
      await expect(
        dispatchStudioAutomationRequest(win, request({ operation: "open", path })),
      ).resolves.toEqual({
        ok: false,
        error: "studio_open_app takes a path relative to the project, such as assets/logo.svg.",
      });
      expect(calls).toEqual([]);
    }
  });

  it("answers only for tabs of its own environment", async () => {
    const foreign: StudioWindowTab = {
      scope: tabScope(ref("t1", OTHER_ENV)),
      tabId: "studio:tab",
      owner: ref("t1", OTHER_ENV),
      sharedWith: [],
    };
    const { win, register } = fakeWindow({ tabs: [foreign] });
    const call = vi.fn(async () => "secret");
    register(foreign.scope, { connection: connection(call), status: status({ api: true }) });
    await expect(
      dispatchStudioAutomationRequest(win, request({ operation: "request", method: "read" })),
    ).resolves.toMatchObject({ ok: false });
    expect(call).not.toHaveBeenCalled();
  });

  it("runs a request against the thread's tab and reports the app's error", async () => {
    const { win, register } = fakeWindow({ tabs: [ownTab("t1"), ownTab("t2")] });
    const call = vi.fn(async (method: string) => {
      if (method === "bad") throw new Error("Unknown method bad");
      return { done: method };
    });
    register(tabScope(ref("t1")), { connection: connection(call), status: status() });
    register(tabScope(ref("t2")), { connection: connection(), status: status() });
    const params = { command: "shape.rect", params: {} };
    await expect(
      dispatchStudioAutomationRequest(
        win,
        request({ operation: "request", threadId: "t1", method: "engine.execute", params }),
      ),
    ).resolves.toEqual({ ok: true, result: { done: "engine.execute" } });
    // Ahead of the broker's own 5 s, so the window's answer, with its reason, arrives first.
    expect(call).toHaveBeenCalledWith("engine.execute", params, 3_500);
    // A short call, such as a recovery read near its deadline, still gives the app a full second.
    await dispatchStudioAutomationRequest(
      win,
      request({ operation: "request", threadId: "t1", method: "ui.inspect", timeoutMs: 1_200 }),
    );
    expect(call).toHaveBeenLastCalledWith("ui.inspect", undefined, 1_000);
    await expect(
      dispatchStudioAutomationRequest(
        win,
        request({ operation: "request", threadId: "t1", method: "bad" }),
      ),
    ).resolves.toEqual({ ok: false, error: "Unknown method bad" });
  });

  it("checks the expected app on the caller's tab it picks, never on another thread's", async () => {
    const { win, register } = fakeWindow({ tabs: [ownTab("t1"), ownTab("t2")] });
    const call = vi.fn(async () => ({ ok: true }));
    register(tabScope(ref("t1")), {
      connection: connection(call),
      status: status({ appId: "soundcraft", api: true }),
    });
    register(tabScope(ref("t2")), {
      connection: connection(call),
      status: status({ appId: "vectorcraft", api: true }),
    });
    const run = (threadId: string) =>
      dispatchStudioAutomationRequest(
        win,
        request({
          operation: "request",
          threadId,
          method: "engine.execute",
          params: { command: "x" },
          expectAppId: "vectorcraft",
        }),
      );
    await expect(run("t1")).resolves.toEqual({
      ok: false,
      error:
        "SoundCraft is open in this thread's Studio tab, not VectorCraft. Nothing ran; call studio_open_app first.",
    });
    expect(call).not.toHaveBeenCalled();
    await expect(run("t2")).resolves.toEqual({ ok: true, result: { ok: true } });
  });

  describe("agent cursor", () => {
    const FRAMES: Record<string, StudioFrameGrid> = {
      blank: { width: 4, height: 2, data: new Uint8ClampedArray(32).fill(255) },
      // The left half turns black: a change centred at a quarter of the width.
      drawn: {
        width: 4,
        height: 2,
        data: new Uint8ClampedArray([
          0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0,
          255, 255, 255, 255, 255, 255, 255, 255, 255,
        ]),
      },
    };

    /** An app whose `draw` command changes the screen; `screenshot` answers when `release` says. */
    function cursorSetup(options: { slowScreenshots?: boolean } = {}) {
      vi.useFakeTimers();
      const { win: fake, register } = fakeWindow({ tabs: [ownTab("t1")] });
      const captures = createStudioAgentCursorCaptures({
        decode: async (png) => FRAMES[png] ?? null,
      });
      const win = { ...fake, agentCursor: captures.request };
      const clicks: Array<{ x: number; y: number }> = [];
      let visible = true;
      captures.register(tabScope(ref("t1")), {
        visibleSize: () => (visible ? { width: 800, height: 400 } : null),
        clickAt: (point) => clicks.push(point),
      });
      let screen = "blank";
      const pending: Array<() => void> = [];
      const log: string[] = [];
      const call = vi.fn(async (method: string, params: unknown) => {
        log.push(method);
        if (method === "ui.screenshot") {
          const shot = { base64: screen };
          if (!options.slowScreenshots) return shot;
          return new Promise((resolve) => pending.push(() => resolve(shot)));
        }
        if (method === "engine.execute") {
          const command = (params as { readonly command: string }).command;
          if (command === "draw") screen = "drawn";
        }
        return { done: method };
      });
      const load = () =>
        register(tabScope(ref("t1")), {
          connection: connection(call),
          status: status({ api: true }),
        });
      load();
      const run = (method: string, command?: string) =>
        dispatchStudioAutomationRequest(
          win,
          request({
            operation: "request",
            threadId: "t1",
            method,
            ...(command === undefined ? {} : { params: { command } }),
          }),
        );
      return {
        run,
        clicks,
        log,
        pending,

        hide: () => (visible = false),
        reload: load,
      };
    }

    it("leaves reads alone and clicks where a command changed the app, after its response", async () => {
      const { run, clicks, log, reload } = cursorSetup();
      for (const read of ["engine.commands", "document.inspect", "ui.inspect", "ui.screenshot"]) {
        await run(read);
      }
      await vi.runAllTimersAsync();
      // The first request takes the baseline in the background; reads never move the cursor.
      expect(log).toEqual([
        "ui.screenshot",
        "engine.commands",
        "document.inspect",
        "ui.inspect",
        "ui.screenshot",
      ]);
      expect(clicks).toEqual([]);

      // The baseline is the "before", whatever its age: nothing runs ahead of the command.
      log.length = 0;
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(run("engine.execute", "draw")).resolves.toMatchObject({ ok: true });
      // The response is back before the "after" capture even starts.
      expect(log).toEqual(["engine.execute"]);
      expect(clicks).toEqual([]);
      await vi.runAllTimersAsync();
      expect(log).toEqual(["engine.execute", "ui.screenshot"]);
      expect(clicks).toEqual([{ x: 200, y: 200 }]);

      // The last "after" is the next "before"; a command that changes nothing never clicks.
      log.length = 0;
      await run("engine.execute", "select");
      await vi.runAllTimersAsync();
      expect(log).toEqual(["engine.execute", "ui.screenshot"]);
      expect(clicks).toHaveLength(1);

      // A reloaded app gets a new connection: its old frame no longer applies.
      reload();
      log.length = 0;
      await run("engine.execute", "select");
      await vi.runAllTimersAsync();
      expect(log).toEqual(["ui.screenshot", "engine.execute", "ui.screenshot"]);
    });

    it("acts on the caller's reachable tab: a shared tab's cursor shows for both threads, and saveTo writes to the caller's workspace without holding the cursor", async () => {
      vi.useFakeTimers();
      const shared = ownTab("t1", ["t2"]);
      let answerSave: (outcome: { status: "saved" }) => void = () => {};
      const saveFile = vi.fn<StudioAutomationWindow["saveFile"]>(
        () => new Promise((resolve) => (answerSave = resolve)),
      );
      const { win: fake, register } = fakeWindow({ tabs: [shared, ownTab("t3")], saveFile });
      const captures = createStudioAgentCursorCaptures({
        decode: async (png) => FRAMES[png] ?? null,
      });
      const win = { ...fake, agentCursor: vi.fn(captures.request) };
      const clicks: string[] = [];
      for (const scope of [shared.scope, tabScope(ref("t3"))]) {
        captures.register(scope, {
          visibleSize: () => ({ width: 800, height: 400 }),
          clickAt: () => clicks.push(scope),
        });
      }
      let screen = "blank";
      const call = vi.fn(async (method: string) => {
        if (method === "ui.screenshot") return { base64: screen };
        screen = screen === "blank" ? "drawn" : "blank";
        return { dataBase64: btoa("<svg/>") };
      });
      register(shared.scope, { connection: connection(call), status: status({ api: true }) });
      register(tabScope(ref("t3")), { connection: connection(), status: status({ api: true }) });
      const run = (threadId: string, saveTo?: string) =>
        dispatchStudioAutomationRequest(
          win,
          request({
            operation: "request",
            threadId,
            method: "engine.execute",
            params: { command: "draw" },
            ...(saveTo === undefined ? {} : { saveTo }),
          }),
        );

      await run("t1");
      await vi.runAllTimersAsync();
      expect(clicks).toEqual([shared.scope]);

      // t2's agent drives the tab t1 shared with it: the same cursor clicks, and the file goes
      // through that tab's save flow into t2's own workspace.
      const saving = run("t2", "art/logo.svg");
      await vi.runAllTimersAsync();
      expect(clicks).toEqual([shared.scope, shared.scope]);
      expect(saveFile).toHaveBeenCalledOnce();
      const [scope, file] = saveFile.mock.calls[0]!;
      expect(scope).toBe(shared.scope);
      expect(file.cwd).toBe("/ws/t2");
      // The click landed while the user still has the save prompt open.
      answerSave({ status: "saved" });
      await expect(saving).resolves.toMatchObject({
        ok: true,
        result: { saveTo: { status: "saved", path: "art/logo.svg" } },
      });
      expect(
        win.agentCursor.mock.calls.every(([cursorScope]) => cursorScope === shared.scope),
      ).toBe(true);
    });

    it("holds a command with no frame yet up by at most the before-budget, and captures nothing while hidden", async () => {
      const { run, log, pending, hide } = cursorSetup({ slowScreenshots: true });
      const response = run("engine.execute", "draw");
      await vi.advanceTimersByTimeAsync(BEFORE_BUDGET_MS - 1);
      expect(log).toEqual(["ui.screenshot"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(log).toEqual(["ui.screenshot", "engine.execute"]);
      await expect(response).resolves.toMatchObject({ ok: true });
      for (const release of pending.splice(0)) release();
      await vi.runAllTimersAsync();

      hide();
      log.length = 0;
      await run("engine.execute", "draw");
      await vi.runAllTimersAsync();
      expect(log).toEqual(["engine.execute"]);
    });
  });

  it("answers rather than throws", async () => {
    const { win } = fakeWindow();
    const throwing = {
      ...win,
      tabs: () => {
        throw new Error("boom");
      },
    };
    await expect(dispatchStudioAutomationRequest(throwing, request({}))).resolves.toEqual({
      ok: false,
      error: "boom",
    });
  });
  describe("saveTo", () => {
    const run = (win: StudioAutomationWindow, saveTo: string) =>
      dispatchStudioAutomationRequest(
        win,
        request({
          operation: "request",
          threadId: "t1",
          method: "engine.execute",
          params: { command: "document.export" },
          saveTo,
        }),
      );
    const exported = { dataBase64: btoa("<svg/>"), bytes: 6, warnings: [] };

    it("writes the returned file into the calling thread's project once the user confirms", async () => {
      const saveFile = vi.fn<StudioAutomationWindow["saveFile"]>(async () => ({
        status: "saved",
      }));
      const { win, register } = fakeWindow({ tabs: [ownTab("t1")], saveFile });
      register(tabScope(ref("t1")), {
        connection: connection(async () => exported),
        status: status(),
      });
      await expect(run(win, "art/logo.svg")).resolves.toEqual({
        ok: true,
        result: {
          result: { dataBase64: "[6 bytes, saved to art/logo.svg]", bytes: 6, warnings: [] },
          saveTo: { status: "saved", path: "art/logo.svg", bytes: 6 },
        },
      });
      expect(saveFile).toHaveBeenCalledOnce();
      const [scope, file] = saveFile.mock.calls[0]!;
      expect(scope).toBe(tabScope(ref("t1")));
      expect(file.cwd).toBe("/ws/t1");
      expect(file.relativePath).toBe("art/logo.svg");
      expect(new TextDecoder().decode(file.bytes)).toBe("<svg/>");
    });

    it("reports a declined save and keeps the data out of the result", async () => {
      const { win, register } = fakeWindow({
        tabs: [ownTab("t1")],
        saveFile: async () => ({ status: "declined" }),
      });
      register(tabScope(ref("t1")), {
        connection: connection(async () => exported),
        status: status(),
      });
      await expect(run(win, "logo.svg")).resolves.toEqual({
        ok: true,
        result: {
          result: { dataBase64: "[6 bytes, not saved]", bytes: 6, warnings: [] },
          saveTo: { status: "declined", path: "logo.svg" },
        },
      });
    });

    it("reports a command that returned no file, without asking the user", async () => {
      const saveFile = vi.fn<StudioAutomationWindow["saveFile"]>();
      const { win, register } = fakeWindow({ tabs: [ownTab("t1")], saveFile });
      register(tabScope(ref("t1")), {
        connection: connection(async () => ({ saved: false })),
        status: status(),
      });
      await expect(run(win, "logo.svg")).resolves.toEqual({
        ok: true,
        result: { result: { saved: false }, saveTo: { status: "no-data" } },
      });
      expect(saveFile).not.toHaveBeenCalled();
    });

    it("refuses a path outside the project before running the command", async () => {
      const call = vi.fn(async () => exported);
      const { win, register } = fakeWindow({ tabs: [ownTab("t1")] });
      register(tabScope(ref("t1")), { connection: connection(call), status: status() });
      const result = await run(win, "../logo.svg");
      expect(result.ok).toBe(false);
      expect(call).not.toHaveBeenCalled();
    });
  });
});

describe("an unshown tab answering an agent", () => {
  it("keeps the tab drawing only while the request is in progress", async () => {
    const { win, register, awake } = fakeWindow({ tabs: [ownTab("t1")] });
    const scope = tabScope(ref("t1"));
    let answer: (value: unknown) => void = () => {};
    register(scope, {
      connection: connection(() => new Promise((resolve) => (answer = resolve))),
      status: status({ api: true }),
    });
    const pending = dispatchStudioAutomationRequest(
      win,
      request({ operation: "request", method: "engine.commands" }),
    );
    await Promise.resolve();
    expect(awake).toEqual([scope]);
    answer(["file.new"]);
    await expect(pending).resolves.toEqual({ ok: true, result: ["file.new"] });
    expect(awake).toEqual([]);
  });

  it("says why when a hidden window's app did not answer", async () => {
    const { win, register } = fakeWindow({ tabs: [ownTab("t1")], hidden: true });
    register(tabScope(ref("t1")), {
      connection: connection(async () => {
        throw new Error("The app did not answer engine.commands within 20 s.");
      }),
      status: status({ api: true, appId: "filmcraft" }),
    });
    const response = await dispatchStudioAutomationRequest(
      win,
      request({ operation: "request", method: "engine.commands" }),
    );
    expect(response).toEqual({
      ok: false,
      error:
        "The app did not answer engine.commands within 20 s. This Hub window is hidden (minimized, or in a background browser tab), and FilmCraft answers only while the window can draw. Ask the user to bring The Hub to the front; anything already sent runs then.",
    });
  });
});
