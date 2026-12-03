import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createPersistedPositionMemory,
  flushAllPersistedPreviewPositions,
  previewPositionPersistence,
  registerPreviewPositionFlushHook,
  registerScrollContainerFlushHook,
} from "./previewPositionStorage";

const DAY_MS = 24 * 60 * 60 * 1000;

function createMemoryStorage(): Storage & { setCalls: number } {
  const store = new Map<string, string>();
  const storage = {
    setCalls: 0,
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      storage.setCalls += 1;
      store.set(key, value);
    },
  };
  return storage;
}

describe("previewPositionStorage", () => {
  afterEach(() => {
    flushAllPersistedPreviewPositions();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("persists and hydrates entries across a simulated page reload", () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const firstLoad = createPersistedPositionMemory<number>({
      storageName: "code-reload",
      limit: 10,
      storage,
      isValid: previewPositionPersistence.code.isValid,
    });

    firstLoad.set("file-a", 420);
    firstLoad.set(null, 999);
    expect(firstLoad.get("file-a")).toBe(420);
    expect(firstLoad.get(null)).toBeUndefined();
    expect(storage.setCalls).toBe(0);

    vi.advanceTimersByTime(300);
    expect(storage.setCalls).toBe(1);
    expect(storage.getItem("t3code:fork:preview-positions:v1:code-reload")).not.toBeNull();

    const afterReload = createPersistedPositionMemory<number>({
      storageName: "code-reload",
      limit: 10,
      storage,
      isValid: previewPositionPersistence.code.isValid,
    });
    expect(afterReload.get("file-a")).toBe(420);
  });

  it("enforces LRU eviction at limit in memory and in storage, even at identical timestamps", () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const now = () => 1_700_000_000_000;

    const first = createPersistedPositionMemory<number>({
      storageName: "lru",
      limit: 2,
      storage,
      now,
      debounceMs: 0,
    });
    first.set("a", 1);
    first.set("b", 2);
    first.set("a", 10);
    first.set("c", 3);

    expect(first.get("b")).toBeUndefined();
    expect(first.get("a")).toBe(10);
    expect(first.get("c")).toBe(3);

    const reloaded = createPersistedPositionMemory<number>({
      storageName: "lru",
      limit: 2,
      storage,
      now,
    });
    expect(reloaded.get("b")).toBeUndefined();
    expect(reloaded.get("a")).toBe(10);
    expect(reloaded.get("c")).toBe(3);
  });

  it("expires entries older than 30 days on hydration and prunes them on flush", () => {
    const storage = createMemoryStorage();
    let currentTime = 1_700_000_000_000;
    const now = () => currentTime;

    const first = createPersistedPositionMemory<number>({
      storageName: "expiry",
      limit: 10,
      storage,
      now,
      debounceMs: 0,
    });
    first.set("stale", 100);

    currentTime += 10 * DAY_MS;
    first.set("fresh", 200);

    // 31 days after "stale", 21 days after "fresh"
    currentTime += 21 * DAY_MS;
    const reloaded = createPersistedPositionMemory<number>({
      storageName: "expiry",
      limit: 10,
      storage,
      now,
      debounceMs: 0,
    });
    expect(reloaded.get("stale")).toBeUndefined();
    expect(reloaded.get("fresh")).toBe(200);

    reloaded.set("newest", 300);
    const raw = storage.getItem("t3code:fork:preview-positions:v1:expiry")!;
    expect(raw).not.toContain('"stale"');
    expect(raw).toContain('"fresh"');
    expect(raw).toContain('"newest"');
  });

  it("handles missing, disabled, throwing, and corrupt storage safely", () => {
    const noStorage = createPersistedPositionMemory<number>({
      storageName: "ssr",
      limit: 5,
      storage: null,
      debounceMs: 0,
    });
    noStorage.set("a", 12);
    expect(noStorage.get("a")).toBe(12);

    const throwingStorage: Storage = {
      length: 0,
      clear() {},
      key: () => null,
      removeItem() {},
      getItem() {
        throw new DOMException("SecurityError");
      },
      setItem() {
        throw new DOMException("QuotaExceededError");
      },
    };
    const guarded = createPersistedPositionMemory<number>({
      storageName: "throwing",
      limit: 5,
      storage: throwingStorage,
      debounceMs: 0,
    });
    expect(() => guarded.get("a")).not.toThrow();
    expect(() => guarded.set("a", 55)).not.toThrow();
    expect(guarded.get("a")).toBe(55);

    const corruptStorage = createMemoryStorage();
    corruptStorage.setItem("t3code:fork:preview-positions:v1:corrupt", "{not valid json");
    const fromCorrupt = createPersistedPositionMemory<number>({
      storageName: "corrupt",
      limit: 5,
      storage: corruptStorage,
      isValid: previewPositionPersistence.code.isValid,
      debounceMs: 0,
    });
    expect(fromCorrupt.get("a")).toBeUndefined();
    fromCorrupt.set("a", 88);
    expect(fromCorrupt.get("a")).toBe(88);

    // Mixed valid and invalid entries in valid v1 wrapper
    const now = () => 1_700_000_000_000;
    corruptStorage.setItem(
      "t3code:fork:preview-positions:v1:mixed",
      JSON.stringify({
        v: 1,
        entries: [
          { k: "bad-negative", v: -5, t: now() },
          { k: "bad-type", v: "not-a-number", t: now() },
          { k: "good", v: 150, t: now() },
        ],
      }),
    );
    const fromMixed = createPersistedPositionMemory<number>({
      storageName: "mixed",
      limit: 5,
      storage: corruptStorage,
      now,
      isValid: previewPositionPersistence.code.isValid,
    });
    expect(fromMixed.get("bad-negative")).toBeUndefined();
    expect(fromMixed.get("bad-type")).toBeUndefined();
    expect(fromMixed.get("good")).toBe(150);
  });

  it("debounces rapid writes and flushes synchronously on pagehide", () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<() => void>>();
    const storage = createMemoryStorage();
    vi.stubGlobal("window", {
      localStorage: storage,
      addEventListener(event: string, listener: () => void) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(listener);
      },
    });

    const mem = createPersistedPositionMemory<number>({
      storageName: "pagehide-flush",
      limit: 10,
      debounceMs: 300,
    });
    mem.set("doc", 10);
    mem.set("doc", 20);
    mem.set("doc", 30);
    expect(storage.setCalls).toBe(0);

    vi.advanceTimersByTime(100);
    expect(storage.setCalls).toBe(0);

    // Simulate pagehide before the 300ms debounce timer fires
    for (const listener of listeners.get("pagehide") ?? []) listener();
    expect(storage.setCalls).toBe(1);

    // Pending timer was cancelled so advancing timers does not write a second time
    vi.advanceTimersByTime(500);
    expect(storage.setCalls).toBe(1);

    const reloaded = createPersistedPositionMemory<number>({
      storageName: "pagehide-flush",
      limit: 10,
    });
    expect(reloaded.get("doc")).toBe(30);
  });

  it("merges concurrent cross-tab writes without clobbering other tabs or newer entries", () => {
    vi.useFakeTimers();
    const sharedStorage = createMemoryStorage();
    let clock = 1_700_000_000_000;
    const now = () => clock;

    const tabA = createPersistedPositionMemory<number>({
      storageName: "cross-tab",
      limit: 10,
      storage: sharedStorage,
      now,
      debounceMs: 300,
    });
    const tabB = createPersistedPositionMemory<number>({
      storageName: "cross-tab",
      limit: 10,
      storage: sharedStorage,
      now,
      debounceMs: 300,
    });

    // Tab A writes key "alpha" and "shared" at t=0
    tabA.set("alpha", 111);
    tabA.set("shared", 1);

    // Tab B writes key "beta" and a newer "shared" at t=100, then flushes immediately
    clock += 100;
    tabB.set("beta", 222);
    tabB.set("shared", 2);
    vi.advanceTimersByTime(100);
    flushAllPersistedPreviewPositions();

    // Even if Tab A flushes later with a buffered older write for "shared", Tab B's newer write wins
    // and both "alpha" and "beta" survive.
    clock += 50;
    const tabC = createPersistedPositionMemory<number>({
      storageName: "cross-tab",
      limit: 10,
      storage: sharedStorage,
      now,
      debounceMs: 300,
    });
    // Buffer a stale write at t=100 (earlier than t=150) on a fresh tab to verify timestamp guard
    const staleClock = clock - 10;
    const staleTab = createPersistedPositionMemory<number>({
      storageName: "cross-tab",
      limit: 10,
      storage: sharedStorage,
      now: () => staleClock,
      debounceMs: 300,
    });
    tabC.set("shared", 3);
    flushAllPersistedPreviewPositions();

    staleTab.set("shared", 999);
    staleTab.set("gamma", 333);
    flushAllPersistedPreviewPositions();

    const verified = createPersistedPositionMemory<number>({
      storageName: "cross-tab",
      limit: 10,
      storage: sharedStorage,
      now,
    });
    expect(verified.get("alpha")).toBe(111);
    expect(verified.get("beta")).toBe(222);
    expect(verified.get("gamma")).toBe(333);
    expect(verified.get("shared")).toBe(3);
  });

  it("strips PDF ratios on serialize while preserving in-memory ratios and validating on deserialize", () => {
    const storage = createMemoryStorage();
    const pdfMemory = createPersistedPositionMemory({
      ...previewPositionPersistence.pdf,
      limit: 50,
      storage,
      debounceMs: 0,
    });

    const fullPosition = {
      page: 4,
      offset: 120.5,
      zoom: 1.25,
      left: 16,
      width: 640,
      ratios: [1.29, 1.29, 1.29, 1.29, 1.29],
    };
    pdfMemory.set("report.pdf:1", fullPosition);

    // In-session read keeps full ratios array
    expect(pdfMemory.get("report.pdf:1")?.ratios).toEqual([1.29, 1.29, 1.29, 1.29, 1.29]);

    // Persisted JSON omits ratios
    const storedRaw = storage.getItem("t3code:fork:preview-positions:v1:pdf")!;
    expect(storedRaw).not.toContain("ratios");

    // Reloaded memory restores page/offset/zoom/left/width with empty ratios
    const reloaded = createPersistedPositionMemory({
      ...previewPositionPersistence.pdf,
      limit: 50,
      storage,
    });
    expect(reloaded.get("report.pdf:1")).toEqual({
      page: 4,
      offset: 120.5,
      zoom: 1.25,
      left: 16,
      width: 640,
      ratios: [],
    });

    // Rejects corrupt persisted PDF records (e.g. width <= 0 avoids divide-by-zero)
    expect(
      previewPositionPersistence.pdf.deserialize({
        page: 1,
        offset: 0,
        zoom: null,
        left: 0,
        width: 0,
      }),
    ).toBeUndefined();
    expect(
      previewPositionPersistence.pdf.deserialize({
        page: -1,
        offset: 0,
        zoom: null,
        left: 0,
        width: 600,
      }),
    ).toBeUndefined();
    expect(
      previewPositionPersistence.pdf.deserialize({
        page: 0,
        offset: 0,
        zoom: 0,
        left: 0,
        width: 600,
      }),
    ).toBeUndefined();
  });

  it("validates markdown, table, and notebook shapes at the storage boundary", () => {
    expect(previewPositionPersistence.markdown.isValid({ index: 3, viewOffset: -12.5 })).toBe(true);
    expect(previewPositionPersistence.markdown.isValid({ index: -1, viewOffset: 0 })).toBe(false);
    expect(previewPositionPersistence.markdown.isValid({ index: 1.5, viewOffset: 0 })).toBe(false);

    expect(previewPositionPersistence.table.isValid({ position: "end", revealKey: null })).toBe(
      true,
    );
    expect(previewPositionPersistence.table.isValid({ position: 42, revealKey: "1:42" })).toBe(
      true,
    );
    expect(previewPositionPersistence.table.isValid({ position: -1, revealKey: null })).toBe(false);

    expect(
      previewPositionPersistence.notebook.isValid({ visible: 40, cell: 25, offset: 14.5 }),
    ).toBe(true);
    expect(previewPositionPersistence.notebook.isValid({ visible: 0, cell: 0, offset: 0 })).toBe(
      false,
    );
  });

  it("runs active code scroll flush hooks synchronously before flushing on pagehide", () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const codeMemory = createPersistedPositionMemory<number>({
      ...previewPositionPersistence.code,
      limit: 10,
      storage,
      debounceMs: 300,
    });
    const positionKey = JSON.stringify(["env-1", "thread-1", "/repo", "src/app.ts"]);
    const statesByKey = new Map([
      [
        positionKey,
        {
          scrollTop: 0,
          scrollContainer: { isConnected: true, scrollTop: 640 },
          restoreFrameId: null as number | null,
        },
      ],
    ]);

    const unregister = registerScrollContainerFlushHook(positionKey, statesByKey, codeMemory);
    const unregisterBroken = registerPreviewPositionFlushHook(() => {
      throw new Error("boom");
    });

    flushAllPersistedPreviewPositions();
    expect(statesByKey.get(positionKey)?.scrollTop).toBe(640);

    const afterReload = createPersistedPositionMemory<number>({
      ...previewPositionPersistence.code,
      limit: 10,
      storage,
    });
    expect(afterReload.get(positionKey)).toBe(640);

    // Pending restoreFrameId prevents overwriting a saved offset with 0
    statesByKey.set(positionKey, {
      scrollTop: 640,
      scrollContainer: { isConnected: true, scrollTop: 0 },
      restoreFrameId: 7,
    });
    flushAllPersistedPreviewPositions();
    expect(codeMemory.get(positionKey)).toBe(640);

    // Disconnected container is ignored
    statesByKey.set(positionKey, {
      scrollTop: 640,
      scrollContainer: { isConnected: false, scrollTop: 0 },
      restoreFrameId: null,
    });
    flushAllPersistedPreviewPositions();
    expect(codeMemory.get(positionKey)).toBe(640);

    // Cleanup stops future saves
    unregister?.();
    unregisterBroken();
    statesByKey.set(positionKey, {
      scrollTop: 640,
      scrollContainer: { isConnected: true, scrollTop: 999 },
      restoreFrameId: null,
    });
    flushAllPersistedPreviewPositions();
    expect(codeMemory.get(positionKey)).toBe(640);
  });
});
