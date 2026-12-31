import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PreviewEvent,
  PreviewListResult,
  PreviewSessionSnapshot,
} from "@t3tools/contracts/preview";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-mobile-preview");

function makeSnapshot(threadId: string, tabId: string): PreviewSessionSnapshot {
  return {
    threadId,
    tabId,
    navStatus: { _tag: "Loading", url: "http://localhost:5173/", title: "" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    runtime: "server",
    reveal: true,
  };
}

const mockPreview = vi.hoisted(() => {
  const listCalls = new Map<string, number>();
  const listResponses = new Map<string, PreviewListResult>();
  const pendingLists = new Map<
    string,
    Array<(result: AsyncResult.AsyncResult<PreviewListResult, never>) => void>
  >();
  return {
    listCalls,
    listResponses,
    pendingLists,
    asyncMode: true,
    eventsAtom: null as Atom.Writable<AsyncResult.AsyncResult<PreviewEvent, never>> | null,
    listAtoms: new Map<string, Atom.Atom<AsyncResult.AsyncResult<PreviewListResult, never>>>(),
    reset() {
      listCalls.clear();
      listResponses.clear();
      pendingLists.clear();
      this.asyncMode = true;
      this.listAtoms.clear();
    },
  };
});

vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("./atom-registry", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("./query", () => ({ useEnvironmentQuery: () => null }));
vi.mock("./session", () => ({
  environmentSession: { preparedConnectionValueAtom: () => Atom.make(null) },
  usePreparedConnection: () => null,
}));
vi.mock("@t3tools/client-runtime/state/preview", async () => {
  const { AsyncResult: AR, Atom: A } = await import("effect/reactivity");
  const eventsAtom = A.make<AsyncResult.AsyncResult<PreviewEvent, never>>(AR.initial()).pipe(
    A.keepAlive,
  );
  mockPreview.eventsAtom = eventsAtom;
  const listFamily = A.family((threadId: string) => {
    const atom = A.make<AsyncResult.AsyncResult<PreviewListResult, never>>((get) => {
      mockPreview.listCalls.set(threadId, (mockPreview.listCalls.get(threadId) ?? 0) + 1);
      const nextValue = () =>
        mockPreview.listResponses.get(threadId) ?? {
          sessions: [],
          serverEpoch: "epoch-1",
          revision: 1,
        };
      if (!mockPreview.asyncMode) {
        return AR.success(nextValue());
      }
      const list = mockPreview.pendingLists.get(threadId) ?? [];
      list.push((result) => get.setSelf(result));
      mockPreview.pendingLists.set(threadId, list);
      return AR.initial(true);
    }).pipe(A.setIdleTTL(0));
    mockPreview.listAtoms.set(threadId, atom);
    return atom;
  });
  return {
    createPreviewEnvironmentAtoms: () => ({
      list: ({ input }: { readonly input: { readonly threadId: string } }) =>
        listFamily(input.threadId),
      events: () => eventsAtom,
    }),
  };
});

import { previewEnvironment, serverBrowserTabsAtom, threadTabsView } from "./preview";

afterEach(() => {
  mockPreview.reset();
  vi.useRealTimers();
});

describe("mobile thread preview tabs", () => {
  it("fetches once on cold open and stays warm across quick unmount/remount within the 5m idle TTL", async () => {
    vi.useFakeTimers();
    const threadA = ThreadId.make("thread-mobile-preview-a");
    const keyA = scopedThreadKey({ environmentId: ENV_ID, threadId: threadA });
    mockPreview.listResponses.set(threadA, {
      sessions: [makeSnapshot(threadA, "tab-1")],
      serverEpoch: "epoch-1",
      revision: 1,
    });

    const registry = AtomRegistry.make();
    const tabsA = serverBrowserTabsAtom(keyA);
    const unmountA = registry.mount(tabsA);

    // Cold open starts a single in-flight list request and must not queue a second refresh.
    await Promise.resolve();
    expect(mockPreview.listCalls.get(threadA)).toBe(1);

    const resolveFirst = mockPreview.pendingLists.get(threadA)?.shift();
    expect(resolveFirst).toBeDefined();
    resolveFirst!(AsyncResult.success(mockPreview.listResponses.get(threadA)!));
    await Promise.resolve();
    expect(registry.get(tabsA)).toMatchObject({ loaded: true });
    expect(registry.get(tabsA).tabs.map((tab) => tab.tabId)).toEqual(["tab-1"]);
    expect(mockPreview.listCalls.get(threadA)).toBe(1);

    // Quick unmount and remount within 5 minutes keeps live events and skips refetching.
    unmountA();
    await vi.advanceTimersByTimeAsync(30_000);
    const liveTab = makeSnapshot(threadA, "tab-live");
    registry.set(
      mockPreview.eventsAtom!,
      AsyncResult.success({
        type: "opened",
        threadId: threadA,
        tabId: liveTab.tabId,
        createdAt: liveTab.updatedAt,
        snapshot: liveTab,
        serverEpoch: "epoch-1",
        revision: 2,
      }),
    );

    const remountA = registry.mount(tabsA);
    await Promise.resolve();
    expect(registry.get(tabsA).tabs.map((tab) => tab.tabId)).toEqual(["tab-1", "tab-live"]);
    expect(mockPreview.listCalls.get(threadA)).toBe(1);

    // After the 5-minute idle TTL expires, revisiting the thread fetches once.
    remountA();
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    mockPreview.listResponses.set(threadA, {
      sessions: [makeSnapshot(threadA, "tab-after-expiry")],
      serverEpoch: "epoch-1",
      revision: 3,
    });
    const remountAfterExpiry = registry.mount(tabsA);
    await Promise.resolve();
    expect(mockPreview.listCalls.get(threadA)).toBe(2);
    const resolveAfterExpiry = mockPreview.pendingLists.get(threadA)?.shift();
    resolveAfterExpiry!(AsyncResult.success(mockPreview.listResponses.get(threadA)!));
    expect(registry.get(tabsA).tabs.map((tab) => tab.tabId)).toEqual(["tab-after-expiry"]);

    remountAfterExpiry();
    registry.dispose();
  });

  it("lists again when a view returns after a failed refresh, while the thread screen reads the tabs", async () => {
    vi.useFakeTimers();
    const thread = ThreadId.make("thread-mobile-preview-failed");
    const key = scopedThreadKey({ environmentId: ENV_ID, threadId: thread });
    const tabs = threadTabsView(key, serverBrowserTabsAtom(key));
    const list = previewEnvironment.list({ environmentId: ENV_ID, input: { threadId: thread } });
    const settle = (result: AsyncResult.AsyncResult<PreviewListResult, unknown>) =>
      mockPreview.pendingLists.get(thread)?.shift()?.(
        result as AsyncResult.AsyncResult<PreviewListResult, never>,
      );
    const answer = { sessions: [], serverEpoch: "epoch-1", revision: 1 };

    const registry = AtomRegistry.make();
    // The thread screen's count stays mounted throughout.
    registry.mount(threadTabsView(key, serverBrowserTabsAtom(key)));
    const unmount = registry.mount(tabs);
    await vi.advanceTimersByTimeAsync(0);
    settle(AsyncResult.success(answer));
    await vi.advanceTimersByTimeAsync(0);
    registry.refresh(list);
    await vi.advanceTimersByTimeAsync(0);
    settle(AsyncResult.fail("unavailable"));
    await vi.advanceTimersByTimeAsync(0);
    expect(mockPreview.listCalls.get(thread)).toBe(2);

    unmount();
    await vi.advanceTimersByTimeAsync(500);
    registry.mount(threadTabsView(key, serverBrowserTabsAtom(key)));
    await vi.advanceTimersByTimeAsync(0);
    expect(mockPreview.listCalls.get(thread)).toBe(3);
    registry.dispose();
  });

  it("preserves #49750 sawLiveList revalidation when mounting over a stale cached or post-disconnect listAtom", async () => {
    const threadB = ThreadId.make("thread-mobile-preview-b");
    const keyB = scopedThreadKey({ environmentId: ENV_ID, threadId: threadB });
    mockPreview.listResponses.set(threadB, {
      sessions: [makeSnapshot(threadB, "tab-pre-disconnect")],
      serverEpoch: "epoch-1",
      revision: 1,
    });

    const registry = AtomRegistry.make();
    const listAtomB = previewEnvironment.list({
      environmentId: ENV_ID,
      input: { threadId: threadB },
    });

    // Simulate listAtom already holding a settled non-waiting result (e.g. cached before disconnect).
    const holdList = registry.mount(listAtomB);
    const resolveInitial = mockPreview.pendingLists.get(threadB)?.shift();
    resolveInitial!(AsyncResult.success(mockPreview.listResponses.get(threadB)!));
    expect(mockPreview.listCalls.get(threadB)).toBe(1);

    // Server state changes while disconnected; mounting threadPreviewTabsAtom must revalidate via sawLiveList.
    mockPreview.listResponses.set(threadB, {
      sessions: [makeSnapshot(threadB, "tab-post-disconnect")],
      serverEpoch: "epoch-1",
      revision: 2,
    });
    const tabsB = serverBrowserTabsAtom(keyB);
    const unmountB = registry.mount(tabsB);
    // Paints cached tabs immediately before the microtask revalidation lands.
    expect(registry.get(tabsB).tabs.map((tab) => tab.tabId)).toEqual(["tab-pre-disconnect"]);

    await Promise.resolve();
    expect(mockPreview.listCalls.get(threadB)).toBe(2);
    const resolveRevalidated = mockPreview.pendingLists.get(threadB)?.shift();
    resolveRevalidated!(AsyncResult.success(mockPreview.listResponses.get(threadB)!));
    expect(registry.get(tabsB).tabs.map((tab) => tab.tabId)).toEqual(["tab-post-disconnect"]);

    // Subsequent live reconnect push while mounted updates tabs without needing remount.
    const resolveReconnect = mockPreview.pendingLists.get(threadB)?.shift();
    expect(resolveReconnect).toBeUndefined();
    registry.refresh(listAtomB);
    expect(mockPreview.listCalls.get(threadB)).toBe(3);
    mockPreview.pendingLists.get(threadB)?.shift()!(
      AsyncResult.success({
        sessions: [makeSnapshot(threadB, "tab-after-reconnect")],
        serverEpoch: "epoch-2",
        revision: 1,
      }),
    );
    expect(registry.get(tabsB).tabs.map((tab) => tab.tabId)).toEqual(["tab-after-reconnect"]);

    unmountB();
    holdList();
    registry.dispose();
  });
});
