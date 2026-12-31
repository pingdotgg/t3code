import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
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

import { readThreadPreviewState, resetPreviewStateForTests } from "~/previewStateStore";
import {
  createPreviewSessionSyncAtom,
  PREVIEW_SESSION_SYNC_IDLE_TTL_MS,
} from "./usePreviewSession";

const ENV = EnvironmentId.make("env-preview-sync");
const THREAD_A = scopeThreadRef(ENV, ThreadId.make("thread-a"));
const THREAD_B = scopeThreadRef(ENV, ThreadId.make("thread-b"));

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

function makeHarness(idleTtlMs = PREVIEW_SESSION_SYNC_IDLE_TTL_MS) {
  const listCalls = new Map<string, number>();
  const listResults = new Map<string, PreviewListResult>();
  const failingLists = new Set<string>();
  const eventsAtom = Atom.make<AsyncResult.AsyncResult<PreviewEvent, never>>(
    AsyncResult.initial(),
  ).pipe(Atom.keepAlive);

  const listFamily = Atom.family((threadId: string) =>
    Atom.make((): AsyncResult.AsyncResult<PreviewListResult, string> => {
      listCalls.set(threadId, (listCalls.get(threadId) ?? 0) + 1);
      if (failingLists.has(threadId)) return AsyncResult.fail("unavailable");
      return AsyncResult.success(
        listResults.get(threadId) ?? {
          sessions: [],
          serverEpoch: "epoch-1",
          revision: 1,
        },
      );
    }).pipe(Atom.setIdleTTL(0)),
  );

  const { sync: syncAtom, view: viewAtom } = createPreviewSessionSyncAtom({
    list: ({ input }) => listFamily(input.threadId),
    events: () => eventsAtom,
    idleTtlMs,
  });

  const registry = AtomRegistry.make();
  return {
    registry,
    syncAtom,
    viewAtom,
    eventsAtom,
    listCalls,
    listResults,
    failingLists,
    listFamily,
    listCount: (threadId: ThreadId) => listCalls.get(threadId) ?? 0,
  };
}

afterEach(() => {
  resetPreviewStateForTests();
  vi.useRealTimers();
});

describe("createPreviewSessionSyncAtom", () => {
  it("lists again when a view returns after a refreshed list failed, while the host holds the sync", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const key = scopedThreadKey(THREAD_A);
    // The desktop host and a second view stay mounted throughout.
    h.registry.mount(h.syncAtom(key));
    h.registry.mount(h.viewAtom(key, "chat"));
    const unmount = h.registry.mount(h.viewAtom(key, "panel"));
    await vi.advanceTimersByTimeAsync(0);
    h.failingLists.add(THREAD_A.threadId);
    h.registry.refresh(h.listFamily(THREAD_A.threadId));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.listCount(THREAD_A.threadId)).toBe(2);

    h.failingLists.clear();
    unmount();
    await vi.advanceTimersByTimeAsync(0);
    h.registry.mount(h.viewAtom(key, "panel"));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.listCount(THREAD_A.threadId)).toBe(3);
  });

  it("avoids redundant preview.list refreshes across thread switches while still applying live events", async () => {
    vi.useFakeTimers();
    const h = makeHarness();

    const unmountA = h.registry.mount(h.syncAtom(scopedThreadKey(THREAD_A)));
    await Promise.resolve();
    expect(h.listCount(THREAD_A.threadId)).toBe(1);
    expect(readThreadPreviewState(THREAD_A).listLoaded).toBe(true);

    unmountA();
    const unmountB = h.registry.mount(h.syncAtom(scopedThreadKey(THREAD_B)));
    await Promise.resolve();
    expect(h.listCount(THREAD_B.threadId)).toBe(1);

    await vi.advanceTimersByTimeAsync(30_000);

    const agentTab = makeSnapshot(THREAD_A.threadId, "tab_agent");
    h.registry.set(
      h.eventsAtom,
      AsyncResult.success({
        type: "opened",
        threadId: THREAD_A.threadId,
        tabId: agentTab.tabId,
        createdAt: agentTab.updatedAt,
        snapshot: agentTab,
        serverEpoch: "epoch-1",
        revision: 2,
      }),
    );
    expect(readThreadPreviewState(THREAD_A).sessions.tab_agent).toEqual(agentTab);

    unmountB();
    const remountA = h.registry.mount(h.syncAtom(scopedThreadKey(THREAD_A)));
    await Promise.resolve();
    expect(h.listCount(THREAD_A.threadId)).toBe(1);
    expect(h.listCount(THREAD_B.threadId)).toBe(1);

    h.listResults.set(THREAD_A.threadId, {
      sessions: [makeSnapshot(THREAD_A.threadId, "tab_after_restart")],
      serverEpoch: "epoch-2",
      revision: 1,
    });
    h.registry.set(
      h.eventsAtom,
      AsyncResult.success({
        type: "opened",
        threadId: THREAD_A.threadId,
        tabId: "tab_after_restart",
        createdAt: "2026-01-01T00:01:00.000Z",
        snapshot: makeSnapshot(THREAD_A.threadId, "tab_after_restart"),
        serverEpoch: "epoch-2",
        revision: 1,
      }),
    );
    await Promise.resolve();
    expect(h.listCount(THREAD_A.threadId)).toBe(2);
    expect(readThreadPreviewState(THREAD_A).serverEpoch).toBe("epoch-2");

    remountA();
    h.registry.dispose();
  });

  it("refetches once after the idle TTL expires and the thread is visited again", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const h = makeHarness(10_000);

    const unmountA = h.registry.mount(h.syncAtom(scopedThreadKey(THREAD_A)));
    await Promise.resolve();
    expect(h.listCount(THREAD_A.threadId)).toBe(1);

    unmountA();
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.resolve();

    const tabAfterExpiry = makeSnapshot(THREAD_A.threadId, "tab_after_expiry");
    h.listResults.set(THREAD_A.threadId, {
      sessions: [tabAfterExpiry],
      serverEpoch: "epoch-1",
      revision: 2,
    });
    const remountA = h.registry.mount(h.syncAtom(scopedThreadKey(THREAD_A)));
    await Promise.resolve();
    expect(h.listCount(THREAD_A.threadId)).toBe(2);
    expect(readThreadPreviewState(THREAD_A).sessions.tab_after_expiry).toEqual(tabAfterExpiry);

    remountA();
    h.registry.dispose();
  });
});
