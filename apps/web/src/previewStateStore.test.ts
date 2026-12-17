import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentId,
  type PreviewEvent,
  type PreviewSessionSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  __testing,
  applyPreviewDesktopState,
  applyPreviewServerEvent as applyPreviewServerEventImpl,
  applyPreviewServerSnapshot,
  beginPreviewSessionClose,
  clearThreadPreviewState,
  MAX_INACTIVE_PREVIEW_THREADS,
  previewStateAtom,
  previewThreadRefsAtom,
  readThreadPreviewState,
  reconcilePreviewServerSessions,
  resetPreviewStateForTests,
  setActivePreviewTab,
} from "./previewStateStore";
import { appAtomRegistry } from "./rpc/atomRegistry";

const environmentId = "env-1" as EnvironmentId;
const ref = scopeThreadRef(environmentId, ThreadId.make("thread-1"));

const makeSnapshot = (overrides: Partial<PreviewSessionSnapshot> = {}): PreviewSessionSnapshot => ({
  threadId: "thread-1",
  tabId: "tab_a",
  navStatus: { _tag: "Loading", url: "http://localhost:5173/", title: "" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

type PreviewEventDraft = PreviewEvent extends infer Event
  ? Event extends { readonly revision: number }
    ? Omit<Event, "revision" | "serverEpoch">
    : never
  : never;

const serverEpoch = "server-a";
let nextServerRevision = 0;
const applyPreviewServerEvent = (eventRef: typeof ref, event: PreviewEventDraft): void => {
  nextServerRevision += 1;
  applyPreviewServerEventImpl(eventRef, {
    ...event,
    serverEpoch,
    revision: nextServerRevision,
  } as PreviewEvent);
};

beforeEach(() => {
  nextServerRevision = 0;
  resetPreviewStateForTests();
});

describe("previewStateStore (single-tab)", () => {
  it("resized event updates tab viewport without changing the active tab", () => {
    const active = makeSnapshot({ tabId: "tab_a" });
    const background = makeSnapshot({ tabId: "tab_b" });
    applyPreviewServerSnapshot(ref, background);
    applyPreviewServerSnapshot(ref, active);

    applyPreviewServerEvent(ref, {
      type: "resized",
      threadId: "thread-1",
      tabId: background.tabId,
      createdAt: "2026-01-01T00:00:01.000Z",
      snapshot: {
        ...background,
        viewport: { _tag: "preset", presetId: "pixel-8", width: 412, height: 915 },
        updatedAt: "2026-01-01T00:00:01.000Z",
      },
    });

    const state = readThreadPreviewState(ref);
    expect(state.activeTabId).toBe(active.tabId);
    expect(state.sessions[background.tabId]?.viewport).toEqual({
      _tag: "preset",
      presetId: "pixel-8",
      width: 412,
      height: 915,
    });
  });

  it("failed events update Back/Forward, keeping them when an older server omits them", () => {
    applyPreviewServerSnapshot(ref, makeSnapshot({ canGoBack: true }));
    const failure = {
      type: "failed",
      threadId: "thread-1",
      tabId: "tab_a",
      url: "http://localhost:5173/",
      title: "",
      code: -2,
      description: "Page crashed",
    } as const;

    applyPreviewServerEvent(ref, { ...failure, createdAt: "2026-01-01T00:00:01.000Z" });
    expect(readThreadPreviewState(ref).sessions.tab_a?.canGoBack).toBe(true);

    applyPreviewServerEvent(ref, {
      ...failure,
      createdAt: "2026-01-01T00:00:02.000Z",
      canGoBack: false,
      canGoForward: true,
    });
    expect(readThreadPreviewState(ref).sessions.tab_a).toMatchObject({
      canGoBack: false,
      canGoForward: true,
    });
  });

  it("optimistically removes a session before the server close event arrives", () => {
    const first = makeSnapshot({ tabId: "tab_a" });
    const second = makeSnapshot({
      tabId: "tab_b",
      updatedAt: "2026-01-01T00:00:01.000Z",
    });
    applyPreviewServerSnapshot(ref, first);
    applyPreviewServerSnapshot(ref, second);

    beginPreviewSessionClose(ref, second.tabId);

    const state = readThreadPreviewState(ref);
    expect(Object.keys(state.sessions)).toEqual([first.tabId]);
    expect(state.activeTabId).toBe(first.tabId);
    expect(state.snapshot?.tabId).toBe(first.tabId);
  });

  it("does not resurrect an intentionally closed tab from a stale list snapshot", () => {
    const snapshot = makeSnapshot();
    applyPreviewServerSnapshot(ref, snapshot);
    beginPreviewSessionClose(ref, snapshot.tabId);

    applyPreviewServerSnapshot(ref, snapshot);

    const state = readThreadPreviewState(ref);
    expect(state.sessions).toEqual({});
    expect(state.snapshot).toBeNull();
  });

  it("does not publish duplicate desktop browser state", () => {
    const snapshot = makeSnapshot();
    applyPreviewServerSnapshot(ref, snapshot);
    const overlay = {
      hasWebContents: true,
      navStatus: { _tag: "Idle" as const },
      canGoBack: true,
      canGoForward: false,
      loading: false,
      zoomFactor: 1,
      pictureInPicture: false,
      colorScheme: "system" as const,
      audioMuted: false,
      audible: false,
      controller: "none" as const,
      viewerSize: null,
      favicon: {
        dataUrl: "data:image/png;base64,AA==",
        pageUrl: "https://example.com",
        capturedAt: 1,
      },
    };
    let updateCount = 0;
    const unsubscribe = appAtomRegistry.subscribe(previewStateAtom(scopedThreadKey(ref)), () => {
      updateCount += 1;
    });

    applyPreviewDesktopState(ref, snapshot.tabId, overlay);
    applyPreviewDesktopState(ref, snapshot.tabId, { ...overlay, favicon: { ...overlay.favicon } });
    applyPreviewDesktopState(ref, snapshot.tabId, {
      ...overlay,
      viewerSize: { width: 1200, height: 900 },
    });
    applyPreviewDesktopState(ref, snapshot.tabId, {
      ...overlay,
      viewerSize: { width: 1200, height: 900 },
    });
    const loaded = {
      ...overlay,
      navStatus: { _tag: "Success" as const, url: "https://example.com/", title: "Example" },
    };
    applyPreviewDesktopState(ref, snapshot.tabId, loaded);
    applyPreviewDesktopState(ref, snapshot.tabId, {
      ...loaded,
      navStatus: { ...loaded.navStatus },
    });
    applyPreviewDesktopState(ref, snapshot.tabId, {
      ...loaded,
      navStatus: { ...loaded.navStatus, url: "https://example.com/next" },
    });
    unsubscribe();

    expect(updateCount).toBe(4);
  });

  it("retains multiple tabs and switches active desktop state", () => {
    const first = makeSnapshot();
    const second = { ...makeSnapshot(), tabId: "tab_2", updatedAt: "2026-01-02T00:00:00.000Z" };
    applyPreviewServerSnapshot(ref, first);
    applyPreviewServerSnapshot(ref, second);
    applyPreviewDesktopState(ref, first.tabId, {
      hasWebContents: true,
      navStatus: { _tag: "Idle" as const },
      canGoBack: true,
      canGoForward: false,
      loading: false,
      zoomFactor: 1,
      pictureInPicture: false,
      colorScheme: "system",
      audioMuted: false,
      audible: false,
      controller: "none",
      viewerSize: null,
      favicon: null,
    });
    setActivePreviewTab(ref, first.tabId);

    const state = readThreadPreviewState(ref);
    expect(Object.keys(state.sessions)).toEqual([first.tabId, second.tabId]);
    expect(state.snapshot?.tabId).toBe(first.tabId);
    expect(state.desktopOverlay?.canGoBack).toBe(true);
  });

  it("reconciles an authoritative session list without focusing a background tab", () => {
    const active = makeSnapshot({ tabId: "tab_a" });
    const stale = makeSnapshot({
      tabId: "tab_stale",
      updatedAt: "2026-01-01T00:00:01.000Z",
    });
    applyPreviewServerSnapshot(ref, stale);
    applyPreviewServerSnapshot(ref, active);
    applyPreviewDesktopState(ref, stale.tabId, {
      hasWebContents: true,
      navStatus: { _tag: "Idle" as const },
      canGoBack: false,
      canGoForward: false,
      loading: false,
      zoomFactor: 1,
      pictureInPicture: false,
      colorScheme: "system",
      audioMuted: false,
      audible: false,
      controller: "none",
      viewerSize: null,
      favicon: null,
    });

    reconcilePreviewServerSessions(ref, { sessions: [active], serverEpoch, revision: 1 });

    const state = readThreadPreviewState(ref);
    expect(Object.keys(state.sessions)).toEqual([active.tabId]);
    expect(state.activeTabId).toBe(active.tabId);
    expect(state.snapshot).toEqual(active);
    expect(state.desktopByTabId[stale.tabId]).toBeUndefined();
  });

  it("keeps the state object when a refetched list changes nothing", () => {
    reconcilePreviewServerSessions(ref, { sessions: [], serverEpoch, revision: 1 });
    const loaded = readThreadPreviewState(ref);

    reconcilePreviewServerSessions(ref, { sessions: [], serverEpoch, revision: 1 });
    expect(readThreadPreviewState(ref)).toBe(loaded);

    const snapshot = makeSnapshot();
    reconcilePreviewServerSessions(ref, { sessions: [snapshot], serverEpoch, revision: 2 });
    expect(readThreadPreviewState(ref).sessions).toEqual({ [snapshot.tabId]: snapshot });
  });

  it("does not publish another state for an unchanged list with a navigated tab", () => {
    const result = { sessions: [makeSnapshot()], serverEpoch, revision: 1 };
    reconcilePreviewServerSessions(ref, result);
    const first = readThreadPreviewState(ref);

    reconcilePreviewServerSessions(ref, result);

    expect(readThreadPreviewState(ref)).toBe(first);
  });

  it("ignores a list response older than the latest server event", () => {
    const snapshot = makeSnapshot();
    applyPreviewServerEvent(ref, {
      type: "opened",
      threadId: "thread-1",
      tabId: snapshot.tabId,
      createdAt: snapshot.updatedAt,
      snapshot,
    });

    reconcilePreviewServerSessions(ref, { sessions: [], serverEpoch, revision: 0 });

    expect(readThreadPreviewState(ref).sessions).toEqual({ [snapshot.tabId]: snapshot });
    expect(readThreadPreviewState(ref).listLoaded).toBe(false);

    const olderTab = makeSnapshot({ tabId: "tab_before_event" });
    reconcilePreviewServerSessions(ref, {
      sessions: [olderTab, snapshot],
      serverEpoch,
      revision: 2,
    });
    expect(readThreadPreviewState(ref).listLoaded).toBe(true);
    expect(readThreadPreviewState(ref).sessions).toEqual({
      [olderTab.tabId]: olderTab,
      [snapshot.tabId]: snapshot,
    });
  });

  it("accepts a lower revision from a newly restarted server", () => {
    const snapshot = makeSnapshot();
    applyPreviewServerEventImpl(ref, {
      type: "opened",
      threadId: "thread-1",
      tabId: snapshot.tabId,
      createdAt: snapshot.updatedAt,
      serverEpoch,
      revision: 12,
      snapshot,
    });

    reconcilePreviewServerSessions(ref, {
      sessions: [],
      serverEpoch: "server-b",
      revision: 0,
    });

    const state = readThreadPreviewState(ref);
    expect(state.sessions).toEqual({});
    expect(state.serverEpoch).toBe("server-b");
    expect(state.serverRevision).toBe(0);
  });

  it("does not replace a streamed snapshot with older SWR data", () => {
    applyPreviewServerSnapshot(
      ref,
      makeSnapshot({
        navStatus: { _tag: "Success", url: "http://localhost:5173/new", title: "New" },
        updatedAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    applyPreviewServerSnapshot(
      ref,
      makeSnapshot({
        navStatus: { _tag: "Success", url: "http://localhost:5173/old", title: "Old" },
        updatedAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    const state = readThreadPreviewState(ref);
    expect(state.snapshot?.navStatus).toEqual({
      _tag: "Success",
      url: "http://localhost:5173/new",
      title: "New",
    });
  });
});

describe("previewStateStore retention", () => {
  it("evicts the least recently used inactive thread states but keeps threads with open tabs", () => {
    const activeRef = scopeThreadRef(environmentId, ThreadId.make("thread-active"));
    applyPreviewServerSnapshot(
      activeRef,
      makeSnapshot({ threadId: "thread-active", tabId: "tab_active" }),
    );
    const inactiveRefs = Array.from({ length: MAX_INACTIVE_PREVIEW_THREADS + 3 }, (_, index) =>
      scopeThreadRef(environmentId, ThreadId.make(`inactive-${index}`)),
    );
    for (const inactiveRef of inactiveRefs) {
      reconcilePreviewServerSessions(inactiveRef, { sessions: [], serverEpoch, revision: 1 });
    }

    const retained = appAtomRegistry.get(previewThreadRefsAtom);
    expect(retained.size).toBe(MAX_INACTIVE_PREVIEW_THREADS + 1);
    expect(retained.has(scopedThreadKey(activeRef))).toBe(true);
    expect(readThreadPreviewState(activeRef).sessions.tab_active).toBeDefined();
    expect(retained.has(scopedThreadKey(inactiveRefs[0]!))).toBe(false);
    expect(readThreadPreviewState(inactiveRefs[0]!)).toBe(__testing.EMPTY_THREAD_PREVIEW_STATE);
    expect(retained.has(scopedThreadKey(inactiveRefs.at(-1)!))).toBe(true);
  });

  it("does not evict a newly written inactive thread when active threads already exceed the inactive cap", () => {
    for (let index = 0; index < MAX_INACTIVE_PREVIEW_THREADS; index += 1) {
      const activeThreadId = ThreadId.make(`many-active-${index}`);
      applyPreviewServerSnapshot(
        scopeThreadRef(environmentId, activeThreadId),
        makeSnapshot({ threadId: activeThreadId, tabId: `tab_active_${index}` }),
      );
    }
    const freshInactive = scopeThreadRef(environmentId, ThreadId.make("fresh-inactive"));
    reconcilePreviewServerSessions(freshInactive, { sessions: [], serverEpoch, revision: 1 });

    const retained = appAtomRegistry.get(previewThreadRefsAtom);
    expect(retained.has(scopedThreadKey(freshInactive))).toBe(true);
  });

  it("keeps a recently touched inactive thread when an older one is evicted", () => {
    const inactiveRefs = Array.from({ length: MAX_INACTIVE_PREVIEW_THREADS }, (_, index) =>
      scopeThreadRef(environmentId, ThreadId.make(`recent-${index}`)),
    );
    for (const inactiveRef of inactiveRefs) {
      reconcilePreviewServerSessions(inactiveRef, { sessions: [], serverEpoch, revision: 1 });
    }
    // Touch the oldest entry so the next write evicts the second oldest instead.
    reconcilePreviewServerSessions(inactiveRefs[0]!, { sessions: [], serverEpoch, revision: 1 });
    const newest = scopeThreadRef(environmentId, ThreadId.make("recent-new"));
    reconcilePreviewServerSessions(newest, { sessions: [], serverEpoch, revision: 1 });

    const retained = appAtomRegistry.get(previewThreadRefsAtom);
    expect(retained.has(scopedThreadKey(inactiveRefs[0]!))).toBe(true);
    expect(retained.has(scopedThreadKey(inactiveRefs[1]!))).toBe(false);
    expect(retained.has(scopedThreadKey(newest))).toBe(true);
  });

  it("drops the thread state and index entry when a thread's previews are cleared", () => {
    applyPreviewServerSnapshot(ref, makeSnapshot());
    expect(appAtomRegistry.get(previewThreadRefsAtom).has(scopedThreadKey(ref))).toBe(true);

    clearThreadPreviewState(ref);

    expect(appAtomRegistry.get(previewThreadRefsAtom).has(scopedThreadKey(ref))).toBe(false);
    expect(readThreadPreviewState(ref)).toBe(__testing.EMPTY_THREAD_PREVIEW_STATE);
  });
});
