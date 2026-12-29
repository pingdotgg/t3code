import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { StudioAutomationRequest } from "@t3tools/contracts/studio";
import { describe, expect, it, vi } from "vite-plus/test";

import { dispatchStudioAutomationRequest, windowStudioStatus } from "./studioAutomationDispatch";
import type { StudioConnectionEntry, StudioFrameStatus } from "./studioConnections";
import type { StudioHostConnection } from "./studioHost";
import {
  dedicatedStudioWindowAutomation,
  type StudioAutomationBase,
} from "./studioWindowAutomation";
import {
  UNOWNED,
  withStudioWindowOwner,
  withStudioWindowSharedWith,
  withoutStudioWindowSharedWith,
  type StudioWindowOwnership,
} from "./studioWindowOwner";

const ENV = "env-a" as EnvironmentId;
const SCOPE = "studio-window:w1";
const t = (id: string) => id as ThreadId;

const frame = (overrides: Partial<StudioFrameStatus> = {}): StudioFrameStatus => ({
  appId: "vectorcraft",
  documentPath: null,
  dirty: false,
  files: true,
  api: true,
  ...overrides,
});

function fakeStudioWindow(initial: StudioWindowOwnership = UNOWNED) {
  let ownership = initial;
  const calls: Array<[string, ...unknown[]]> = [];
  const request = vi.fn<StudioHostConnection["request"]>(async () => ({
    dataBase64: btoa("<svg/>"),
  }));
  const connection: StudioHostConnection = {
    open: (...args) => calls.push(["import", ...args]),
    saved: () => {},
    signIn: () => {},
    request,
    dispose: () => {},
  };
  const entries = new Map<string, StudioConnectionEntry>([
    [SCOPE, { connection, status: frame() }],
  ]);
  const base: StudioAutomationBase = {
    environmentId: ENV,
    hidden: () => false,
    keepAwake: () => () => {},
    entries: () => entries,
    subscribe: () => () => {},
    focused: () => true,
    workspaceRoot: (thread) => `/ws/${thread.threadId}`,
    selectApp: (...args) => calls.push(["selectApp", ...args]),
    openDocument: (...args) => calls.push(["openDocument", ...args]),
    agentCursor: () => null,
    saveFile: async (scope, file) => {
      calls.push(["saveFile", scope, file.cwd, file.relativePath]);
      return { status: "saved" };
    },
    readFile: async () => new ArrayBuffer(4),
  };
  const win = dedicatedStudioWindowAutomation(base, SCOPE, () => ownership);
  const set = (next: (current: StudioWindowOwnership) => StudioWindowOwnership) => {
    ownership = next(ownership);
  };
  return { win, calls, request, set, entries };
}

const call = (threadId: string, overrides: Partial<StudioAutomationRequest> = {}) =>
  ({
    requestId: "r1",
    operation: "request",
    method: "engine.commands",
    threadId,
    timeoutMs: 1_000,
    ...overrides,
  }) satisfies StudioAutomationRequest;

const NO_TAB = {
  ok: false,
  error: "This thread has no Studio tab open in this Hub window. Call studio_open_app first.",
};

describe("a dedicated Studio window as a host", () => {
  it("reports no tab and answers nobody while it has no owner", async () => {
    const { win, request } = fakeStudioWindow();
    expect(windowStudioStatus(win)).toEqual({ focused: true, tabs: [], window: true });
    await expect(dispatchStudioAutomationRequest(win, call("t1"))).resolves.toEqual(NO_TAB);
    const open = await dispatchStudioAutomationRequest(
      win,
      call("t1", { operation: "open", appId: "vectorcraft" }),
    );
    expect(open.ok).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it("is driven by its owner's agent and not by another thread's", async () => {
    const { win, request } = fakeStudioWindow(withStudioWindowOwner(t("t1")));
    expect(windowStudioStatus(win).tabs).toEqual([
      expect.objectContaining({ tabId: SCOPE, ownerThreadId: "t1", sharedWith: [] }),
    ]);
    await expect(dispatchStudioAutomationRequest(win, call("t1"))).resolves.toMatchObject({
      ok: true,
    });
    await expect(dispatchStudioAutomationRequest(win, call("t2"))).resolves.toEqual(NO_TAB);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("lets a thread it is shared with drive it until sharing stops", async () => {
    const { win, set } = fakeStudioWindow(withStudioWindowOwner(t("t1")));
    set((current) => withStudioWindowSharedWith(current, t("t2")));
    await expect(dispatchStudioAutomationRequest(win, call("t2"))).resolves.toMatchObject({
      ok: true,
    });
    // Checked again here, so it holds before the window's next report reaches the broker.
    set((current) => withoutStudioWindowSharedWith(current, t("t2")));
    await expect(dispatchStudioAutomationRequest(win, call("t2"))).resolves.toEqual(NO_TAB);
    // A new owner starts with nobody shared.
    set((current) => withStudioWindowSharedWith(current, t("t2")));
    set(() => withStudioWindowOwner(t("t3")));
    await expect(dispatchStudioAutomationRequest(win, call("t2"))).resolves.toEqual(NO_TAB);
    await expect(dispatchStudioAutomationRequest(win, call("t1"))).resolves.toEqual(NO_TAB);
  });

  it("opens the owner's document in the window, not in a new tab", async () => {
    const { win, calls } = fakeStudioWindow(withStudioWindowOwner(t("t1")));
    const opened = await dispatchStudioAutomationRequest(
      win,
      call("t1", { operation: "open", path: "art/logo.svg" }),
    );
    expect(opened).toMatchObject({ ok: true, result: { tabId: SCOPE } });
    expect(calls).toEqual([
      ["selectApp", SCOPE, "vectorcraft"],
      [
        "openDocument",
        SCOPE,
        "vectorcraft",
        { environmentId: ENV, cwd: "/ws/t1", relativePath: "art/logo.svg" },
      ],
    ]);
  });

  it("refuses a sharer's new document, which belongs in a tab of its own", async () => {
    const { win, calls } = fakeStudioWindow(
      withStudioWindowSharedWith(withStudioWindowOwner(t("t1")), t("t2")),
    );
    const opened = await dispatchStudioAutomationRequest(
      win,
      call("t2", { operation: "open", path: "art/logo.svg" }),
    );
    expect(opened.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("guards the owner's unsaved work", async () => {
    const { win, entries, calls } = fakeStudioWindow(withStudioWindowOwner(t("t1")));
    const entry = entries.get(SCOPE)!;
    entries.set(SCOPE, { ...entry, status: frame({ dirty: true }) });
    const opened = await dispatchStudioAutomationRequest(
      win,
      call("t1", { operation: "open", path: "art/logo.svg" }),
    );
    expect(opened).toMatchObject({ ok: false, error: expect.stringMatching(/unsaved changes/u) });
    expect(calls).toEqual([]);
  });

  it("saves a command's file to the caller's workspace, also for a sharer", async () => {
    const { win, calls } = fakeStudioWindow(
      withStudioWindowSharedWith(withStudioWindowOwner(t("t1")), t("t2")),
    );
    const saved = await dispatchStudioAutomationRequest(
      win,
      call("t2", { method: "engine.execute", saveTo: "out/logo.svg" }),
    );
    expect(saved).toMatchObject({
      ok: true,
      result: { saveTo: { status: "saved", path: "out/logo.svg" } },
    });
    expect(calls).toEqual([["saveFile", SCOPE, "/ws/t2", "out/logo.svg"]]);
  });

  it("imports into the window for a sharer, from the sharer's workspace", async () => {
    const { win, entries, calls } = fakeStudioWindow(
      withStudioWindowSharedWith(withStudioWindowOwner(t("t1")), t("t2")),
    );
    const entry = entries.get(SCOPE)!;
    entries.set(SCOPE, { ...entry, status: frame({ appId: "soundcraft" }) });
    const imported = await dispatchStudioAutomationRequest(
      win,
      call("t2", { operation: "open", appId: "soundcraft", path: "kick.wav", import: true }),
    );
    expect(imported).toMatchObject({ ok: true, result: { tabId: SCOPE } });
    expect(calls).toEqual([["import", "kick.wav", expect.any(ArrayBuffer)]]);
  });
});
