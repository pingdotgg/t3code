import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  BrowserApi,
  BrowserTab,
  TabCreateProperties,
  WebNavigationDetails,
} from "../shared/browserApi.ts";
import { BridgeOperationError, PolicyGate } from "./policyGate.ts";
import { TabRegistry, type ManagedTab, type TabEventPayload } from "./tabRegistry.ts";

type Listener = (details: WebNavigationDetails) => void;
type RemovedListener = (tabId: number, removeInfo: { readonly windowId: number }) => void;

const makeApi = (created: BrowserTab, refreshed: BrowserTab) => {
  const committed: Listener[] = [];
  const completed: Listener[] = [];
  const errors: Listener[] = [];
  const removed: RemovedListener[] = [];
  const create = vi.fn(async (_properties: TabCreateProperties) => created);
  const get = vi.fn(async (_tabId: number) => refreshed);
  const remove = vi.fn(async (_tabId: number) => undefined);
  const update = vi.fn(async (_tabId: number, _properties: { url?: string }) => undefined);
  const executeScript = vi.fn(async () => [{ result: true }]);
  const event = (sink: Listener[]) => ({
    addListener: (listener: Listener) => sink.push(listener),
    removeListener: () => undefined,
  });
  const api = {
    tabs: {
      create,
      get,
      remove,
      update,
      query: vi.fn(async () => []),
      sendMessage: vi.fn(async () => ({ ok: true, result: null })),
      onRemoved: {
        addListener: (listener: RemovedListener) => removed.push(listener),
        removeListener: () => undefined,
      },
    },
    webNavigation: {
      onCommitted: event(committed),
      onCompleted: event(completed),
      onErrorOccurred: event(errors),
    },
    contextualIdentities: { query: vi.fn(async () => []), create: vi.fn() },
    scripting: { executeScript },
  } as unknown as BrowserApi;
  return { api, create, get, remove, update, executeScript, committed, completed, errors, removed };
};

const makeRegistry = (
  api: BrowserApi,
  policy: PolicyGate,
  options?: {
    readonly emit?: (event: TabEventPayload) => void;
    readonly onCapture?: (threadId: string, tabId: string) => void;
    readonly onClosed?: (tab: ManagedTab) => void;
  },
) => {
  const registry = new TabRegistry({
    api,
    policy,
    emit: options?.emit ?? (() => undefined),
    ...(options?.onCapture === undefined ? {} : { onCapture: options.onCapture }),
    ...(options?.onClosed === undefined ? {} : { onClosed: options.onClosed }),
  });
  registry.install();
  return registry;
};

afterEach(() => {
  vi.useRealTimers();
});

describe("TabRegistry.openTab", () => {
  it("waits for the first navigation, then refreshes the real url and injects the content script", async () => {
    vi.useFakeTimers();
    const { api, get, executeScript } = makeApi(
      { id: 1, url: "https://example.com", title: "", status: "loading", windowId: 9 },
      { id: 1, url: "https://example.com/final", title: "Final", status: "complete" },
    );
    const policy = new PolicyGate({ authorizedContainerIds: ["work"] });
    const registry = makeRegistry(api, policy);

    const opening = registry.openTab({
      threadId: "thread-1",
      tabId: "tab-1",
      url: "https://example.com",
      containerId: "work",
      timeoutMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(1_001);
    const opened = await opening;

    expect(get).toHaveBeenCalledWith(1);
    expect(opened).toEqual({ url: "https://example.com/final", title: "Final" });
    expect(executeScript).toHaveBeenCalled();
    expect(registry.find("thread-1", "tab-1")?.url).toBe("https://example.com/final");
  });

  it("returns as soon as a completed navigation settles", async () => {
    vi.useFakeTimers();
    const { api, get, completed } = makeApi(
      { id: 2, url: "https://example.com", title: "", status: "loading", windowId: 9 },
      { id: 2, url: "https://example.com/done", title: "Done", status: "complete" },
    );
    const policy = new PolicyGate({ authorizedContainerIds: ["work"] });
    const registry = makeRegistry(api, policy);

    const opening = registry.openTab({
      threadId: "thread-1",
      tabId: "tab-1",
      url: "https://example.com",
      containerId: "work",
      timeoutMs: 30_000,
    });
    // Let create() and the load waiter settle before the event is delivered.
    await vi.advanceTimersByTimeAsync(0);
    completed[0]!({ tabId: 2, frameId: 0, url: "https://example.com/done" });
    const opened = await opening;

    expect(get).toHaveBeenCalledWith(2);
    expect(opened.url).toBe("https://example.com/done");
  });

  it("does not wait when the created tab is already complete", async () => {
    const { api, get, executeScript } = makeApi(
      { id: 3, url: "about:blank", title: "New Tab", status: "complete", windowId: 9 },
      { id: 3, url: "https://example.com/never", title: "Never", status: "complete" },
    );
    const policy = new PolicyGate({ authorizedContainerIds: ["work"] });
    const registry = makeRegistry(api, policy);

    const opened = await registry.openTab({
      threadId: "thread-1",
      tabId: "tab-1",
      containerId: "work",
    });

    expect(opened).toEqual({ url: "about:blank", title: "New Tab" });
    expect(get).not.toHaveBeenCalled();
    expect(executeScript).toHaveBeenCalled();
  });

  it("blocks an open that redirects to a denylisted host without injecting content", async () => {
    vi.useFakeTimers();
    const { api, get, remove, update, executeScript, completed } = makeApi(
      { id: 4, url: "https://example.com", title: "", status: "loading", windowId: 9 },
      { id: 4, url: "https://blocked.example/secret", title: "Secret", status: "complete" },
    );
    const policy = new PolicyGate({
      authorizedContainerIds: ["work"],
      denylist: ["blocked.example"],
    });
    const emitted: TabEventPayload[] = [];
    let captured = 0;
    const registry = makeRegistry(api, policy, {
      emit: (event) => emitted.push(event),
      onCapture: () => {
        captured += 1;
      },
    });

    const opening = registry
      .openTab({
        threadId: "thread-1",
        tabId: "tab-1",
        url: "https://example.com",
        containerId: "work",
        timeoutMs: 30_000,
      })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    completed[0]!({ tabId: 4, frameId: 0, url: "https://blocked.example/secret" });
    const error = await opening;

    expect(error).toBeInstanceOf(BridgeOperationError);
    expect((error as BridgeOperationError).message).toContain("blocked");
    expect(update).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith(4);
    expect(registry.find("thread-1", "tab-1")).toBeUndefined();
    expect(executeScript).not.toHaveBeenCalled();
    expect(captured).toBe(0);
    expect(emitted.some((event) => event.url?.includes("blocked.example"))).toBe(false);
    expect(get).toHaveBeenCalledWith(4);
  });

  it("does not expose a denylisted navigation error or update the tab url", async () => {
    vi.useFakeTimers();
    const { api, errors } = makeApi(
      { id: 6, url: "https://example.com", title: "Example", status: "complete", windowId: 9 },
      { id: 6, url: "https://example.com", title: "Example", status: "complete" },
    );
    const policy = new PolicyGate({
      authorizedContainerIds: ["work"],
      denylist: ["blocked.example"],
    });
    const emitted: TabEventPayload[] = [];
    const registry = makeRegistry(api, policy, { emit: (event) => emitted.push(event) });
    await registry.openTab({
      threadId: "thread-1",
      tabId: "tab-1",
      url: "https://example.com",
      containerId: "work",
    });
    emitted.length = 0;

    errors[0]!({
      tabId: 6,
      frameId: 0,
      url: "https://blocked.example/secret",
      error: "NS_ERROR_UNKNOWN_HOST",
    });
    expect(emitted).toEqual([]);
    expect(registry.find("thread-1", "tab-1")?.url).toBe("https://example.com");

    policy.setPaused(true);
    errors[0]!({
      tabId: 6,
      frameId: 0,
      url: "https://example.com/next",
      error: "NS_ERROR_UNKNOWN_HOST",
    });
    expect(emitted).toEqual([]);
  });

  it("omits a blocked url from closed events on close and browser removal", async () => {
    const { api, create, committed, removed } = makeApi(
      { id: 7, url: "https://example.com", title: "Example", status: "complete", windowId: 9 },
      { id: 7, url: "https://example.com", title: "Example", status: "complete" },
    );
    create
      .mockResolvedValueOnce({
        id: 7,
        url: "https://example.com",
        title: "Example",
        status: "complete",
        windowId: 9,
      })
      .mockResolvedValueOnce({
        id: 8,
        url: "https://example.com",
        title: "Example",
        status: "complete",
        windowId: 9,
      });
    const policy = new PolicyGate({
      authorizedContainerIds: ["work"],
      denylist: ["blocked.example"],
    });
    const emitted: TabEventPayload[] = [];
    const registry = makeRegistry(api, policy, { emit: (event) => emitted.push(event) });

    await registry.openTab({
      threadId: "thread-1",
      tabId: "tab-1",
      url: "https://example.com",
      containerId: "work",
    });
    committed[0]!({ tabId: 7, frameId: 0, url: "https://blocked.example/secret" });
    emitted.length = 0;
    await registry.close("thread-1", "tab-1");
    expect(emitted).toContainEqual({ threadId: "thread-1", tabId: "tab-1", event: "closed" });
    expect(emitted.some((event) => event.url?.includes("blocked.example"))).toBe(false);

    await registry.openTab({
      threadId: "thread-1",
      tabId: "tab-2",
      url: "https://example.com",
      containerId: "work",
    });
    committed[0]!({ tabId: 8, frameId: 0, url: "https://blocked.example/secret" });
    emitted.length = 0;
    removed[0]!(8, { windowId: 9 });
    expect(emitted).toContainEqual({ threadId: "thread-1", tabId: "tab-2", event: "closed" });
    expect(emitted.some((event) => event.url?.includes("blocked.example"))).toBe(false);
  });

  it("blocks a navigate redirect to a denylisted host and does not emit or return it", async () => {
    vi.useFakeTimers();
    const { api, get, update, completed } = makeApi(
      { id: 5, url: "https://example.com", title: "Example", status: "complete", windowId: 9 },
      { id: 5, url: "https://example.com", title: "Example", status: "complete" },
    );
    const policy = new PolicyGate({
      authorizedContainerIds: ["work"],
      denylist: ["blocked.example"],
    });
    const emitted: TabEventPayload[] = [];
    let captured = 0;
    const registry = makeRegistry(api, policy, {
      emit: (event) => emitted.push(event),
      onCapture: () => {
        captured += 1;
      },
    });
    await registry.openTab({
      threadId: "thread-1",
      tabId: "tab-1",
      url: "https://example.com",
      containerId: "work",
    });
    emitted.length = 0;
    update.mockClear();
    get.mockResolvedValue({
      id: 5,
      url: "https://blocked.example/secret",
      title: "Secret",
      status: "complete",
    });

    const navigating = registry
      .navigate({
        threadId: "thread-1",
        tabId: "tab-1",
        url: "https://example.com/next",
        timeoutMs: 30_000,
      })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    completed[0]!({ tabId: 5, frameId: 0, url: "https://blocked.example/secret" });
    const error = await navigating;

    expect(error).toBeInstanceOf(BridgeOperationError);
    expect((error as BridgeOperationError).message).toContain("blocked");
    expect(update).toHaveBeenCalledWith(5, { url: "https://example.com/next" });
    expect(update).toHaveBeenLastCalledWith(5, { url: "about:blank" });
    expect(captured).toBe(0);
    expect(emitted.some((event) => event.url?.includes("blocked.example"))).toBe(false);
  });
});

describe("TabRegistry kill switch and human input guards", () => {
  it("suppresses navigation events, content injection, and capture while paused", async () => {
    vi.useFakeTimers();
    const { api, executeScript, committed, completed, errors } = makeApi(
      { id: 31, url: "https://example.com", title: "Example", status: "complete", windowId: 9 },
      { id: 31, url: "https://example.com", title: "Example", status: "complete" },
    );
    const policy = new PolicyGate({ authorizedContainerIds: ["work"] });
    const emitted: TabEventPayload[] = [];
    let captured = 0;
    const registry = makeRegistry(api, policy, {
      emit: (event) => emitted.push(event),
      onCapture: () => {
        captured += 1;
      },
    });
    await registry.openTab({
      threadId: "thread-1",
      tabId: "tab-1",
      url: "https://example.com",
      containerId: "work",
    });
    emitted.length = 0;
    executeScript.mockClear();
    policy.setPaused(true);

    committed[0]!({ tabId: 31, frameId: 0, url: "https://example.com/next" });
    expect(emitted).toEqual([]);
    expect(executeScript).not.toHaveBeenCalled();

    completed[0]!({ tabId: 31, frameId: 0, url: "https://example.com/next" });
    expect(emitted).toEqual([]);
    expect(captured).toBe(0);

    errors[0]!({
      tabId: 31,
      frameId: 0,
      url: "https://example.com/next",
      error: "NS_ERROR_FAILURE",
    });
    expect(emitted).toEqual([]);

    // A navigate waiter still settles while paused instead of hanging until its timeout.
    const navigating = registry.navigate({
      threadId: "thread-1",
      tabId: "tab-1",
      url: "https://example.com/next",
      timeoutMs: 30_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    completed[0]!({ tabId: 31, frameId: 0, url: "https://example.com/next" });
    await navigating;
    expect(emitted).toEqual([]);
    expect(captured).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("emits closed without the url while paused on close and browser removal", async () => {
    const { api, create, removed } = makeApi(
      { id: 41, url: "https://example.com", title: "Example", status: "complete", windowId: 9 },
      { id: 41, url: "https://example.com", title: "Example", status: "complete" },
    );
    create
      .mockResolvedValueOnce({
        id: 41,
        url: "https://example.com",
        title: "Example",
        status: "complete",
        windowId: 9,
      })
      .mockResolvedValueOnce({
        id: 42,
        url: "https://example.com",
        title: "Example",
        status: "complete",
        windowId: 9,
      });
    const policy = new PolicyGate({ authorizedContainerIds: ["work"] });
    const emitted: TabEventPayload[] = [];
    const registry = makeRegistry(api, policy, { emit: (event) => emitted.push(event) });

    await registry.openTab({
      threadId: "thread-1",
      tabId: "tab-1",
      url: "https://example.com",
      containerId: "work",
    });
    await registry.openTab({
      threadId: "thread-1",
      tabId: "tab-2",
      url: "https://example.com",
      containerId: "work",
    });
    emitted.length = 0;
    policy.setPaused(true);

    await registry.close("thread-1", "tab-1");
    expect(emitted).toContainEqual({ threadId: "thread-1", tabId: "tab-1", event: "closed" });
    expect(emitted.some((event) => "url" in event)).toBe(false);

    emitted.length = 0;
    removed[0]!(42, { windowId: 9 });
    expect(emitted).toContainEqual({ threadId: "thread-1", tabId: "tab-2", event: "closed" });
    expect(emitted.some((event) => "url" in event)).toBe(false);
  });

  it("blocks humanInput events under pause, container revocation, and the denylist", async () => {
    const { api, committed } = makeApi(
      { id: 51, url: "https://example.com", title: "Example", status: "complete", windowId: 9 },
      { id: 51, url: "https://example.com", title: "Example", status: "complete" },
    );
    const policy = new PolicyGate({
      authorizedContainerIds: ["work"],
      denylist: ["blocked.example"],
    });
    const emitted: TabEventPayload[] = [];
    const registry = makeRegistry(api, policy, { emit: (event) => emitted.push(event) });
    await registry.openTab({
      threadId: "thread-1",
      tabId: "tab-1",
      url: "https://example.com",
      containerId: "work",
    });

    registry.emitHumanInput(999);
    expect(emitted).toEqual([]);
    registry.emitHumanInput(51);
    expect(emitted).toContainEqual({
      threadId: "thread-1",
      tabId: "tab-1",
      event: "humanInput",
    });

    emitted.length = 0;
    policy.setPaused(true);
    registry.emitHumanInput(51);
    expect(emitted).toEqual([]);

    policy.setPaused(false);
    policy.revokeContainer("work");
    registry.emitHumanInput(51);
    expect(emitted).toEqual([]);

    policy.authorizeContainer("work");
    committed[0]!({ tabId: 51, frameId: 0, url: "https://blocked.example/secret" });
    registry.emitHumanInput(51);
    expect(emitted).toEqual([]);

    committed[0]!({ tabId: 51, frameId: 0, url: "https://example.com/ok" });
    emitted.length = 0;
    registry.emitHumanInput(51);
    expect(emitted).toHaveLength(1);
  });
});

describe("TabRegistry replacement and lifecycle", () => {
  it("closes an existing tab with the same identity before replacing it", async () => {
    const { api, create, remove, executeScript } = makeApi(
      { id: 11, url: "about:blank", title: "First", status: "complete", windowId: 9 },
      { id: 11, url: "about:blank", title: "First", status: "complete" },
    );
    create
      .mockResolvedValueOnce({
        id: 11,
        url: "about:blank",
        title: "First",
        status: "complete",
        windowId: 9,
      })
      .mockResolvedValueOnce({
        id: 12,
        url: "about:blank",
        title: "Second",
        status: "complete",
        windowId: 9,
      });
    const policy = new PolicyGate({ authorizedContainerIds: ["work"] });
    const emitted: TabEventPayload[] = [];
    const closed: Array<{ browserTabId: number; tabId: string }> = [];
    const registry = makeRegistry(api, policy, {
      emit: (event) => emitted.push(event),
      onClosed: (tab) => closed.push({ browserTabId: tab.browserTabId, tabId: tab.tabId }),
    });

    await registry.openTab({ threadId: "thread-1", tabId: "tab-1", containerId: "work" });
    await registry.openTab({ threadId: "thread-1", tabId: "tab-1", containerId: "work" });

    expect(create).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledWith(11);
    expect(emitted).toContainEqual({
      threadId: "thread-1",
      tabId: "tab-1",
      event: "closed",
    });
    expect(closed).toEqual([{ browserTabId: 11, tabId: "tab-1" }]);
    expect(registry.find("thread-1", "tab-1")?.browserTabId).toBe(12);
    expect(executeScript).toHaveBeenCalledTimes(2);
  });

  it("forgets the tab group when the last tab for a thread closes", async () => {
    const { api, create, remove } = makeApi(
      { id: 21, url: "about:blank", title: "", status: "complete", windowId: 9 },
      { id: 21, url: "about:blank", title: "", status: "complete" },
    );
    create
      .mockResolvedValueOnce({
        id: 21,
        url: "about:blank",
        title: "",
        status: "complete",
        windowId: 9,
      })
      .mockResolvedValueOnce({
        id: 22,
        url: "about:blank",
        title: "",
        status: "complete",
        windowId: 9,
      });
    let nextGroupId = 1;
    const group = vi.fn(
      async (options: { groupId?: number; createProperties?: { windowId?: number } }) =>
        options.groupId !== undefined ? options.groupId : nextGroupId++,
    );
    (api.tabs as unknown as { group: typeof group }).group = group;
    const policy = new PolicyGate({ authorizedContainerIds: ["work"] });
    const registry = makeRegistry(api, policy);

    await registry.openTab({ threadId: "thread-1", tabId: "tab-a", containerId: "work" });
    await vi.waitFor(() => expect(group).toHaveBeenCalledTimes(1));
    expect(group.mock.calls[0]?.[0]).toMatchObject({ createProperties: { windowId: 9 } });
    await registry.close("thread-1", "tab-a");
    expect(remove).toHaveBeenCalledWith(21);

    await registry.openTab({ threadId: "thread-1", tabId: "tab-b", containerId: "work" });
    await vi.waitFor(() => expect(group).toHaveBeenCalledTimes(2));
    expect(group.mock.calls[1]?.[0]).not.toHaveProperty("groupId");
    expect(group.mock.calls[1]?.[0]).toMatchObject({ createProperties: { windowId: 9 } });
    await registry.close("thread-1", "tab-b");
    expect(remove).toHaveBeenCalledWith(22);
  });
});
