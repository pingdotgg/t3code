import type { BrowserApi, ContextualIdentity, WebNavigationDetails } from "../shared/browserApi.ts";
import type { BridgeContainer, TabEvent } from "../shared/protocol.ts";
import { executionError, type PolicyGate } from "./policyGate.ts";
import { shortThreadId } from "../shared/values.ts";

export interface ManagedTab {
  readonly threadId: string;
  readonly tabId: string;
  readonly browserTabId: number;
  readonly cookieStoreId: string;
  readonly agentOwned: true;
  url: string | null;
  title: string | null;
}

export interface ContainerListing extends BridgeContainer {
  readonly authorized: boolean;
}

export interface TabEventPayload {
  readonly threadId: string;
  readonly tabId: string;
  readonly event: TabEvent;
  readonly url?: string;
  readonly title?: string;
  readonly code?: number;
  readonly description?: string;
}

export type TabEventSink = (event: TabEventPayload) => void;

export interface TabRegistryOptions {
  readonly api: BrowserApi;
  readonly policy: PolicyGate;
  readonly emit: TabEventSink;
  readonly onCapture?: (threadId: string, tabId: string) => void;
  readonly onContentReady?: (tab: ManagedTab) => void;
  readonly onClosed?: (tab: ManagedTab) => void;
}

const tabKey = (threadId: string, tabId: string) => `${threadId}\u0000${tabId}`;
const AGENT_CONTAINER_NAME = "T3 Agent";

const containerOf = (identity: ContextualIdentity): BridgeContainer => ({
  id: identity.cookieStoreId,
  name: identity.name,
  ...(identity.color === undefined ? {} : { color: identity.color }),
  ...(identity.icon === undefined ? {} : { icon: identity.icon }),
});

export class TabRegistry {
  private readonly options: TabRegistryOptions;
  private readonly byKey = new Map<string, ManagedTab>();
  private readonly byBrowserTab = new Map<number, ManagedTab>();
  private readonly latestByThread = new Map<string, string>();
  private readonly groupByThread = new Map<string, number>();
  private readonly loadWaiters = new Map<number, Set<() => void>>();
  private uninstall: (() => void) | null = null;

  constructor(options: TabRegistryOptions) {
    this.options = options;
  }

  install(): () => void {
    if (this.uninstall !== null) return this.uninstall;
    const { api } = this.options;
    const onRemoved = (browserTabId: number) => this.handleRemoved(browserTabId);
    const onCommitted = (details: WebNavigationDetails) => this.handleCommitted(details);
    const onCompleted = (details: WebNavigationDetails) => this.handleCompleted(details);
    const onError = (details: WebNavigationDetails) => this.handleNavigationError(details);
    api.tabs.onRemoved.addListener(onRemoved);
    api.webNavigation.onCommitted.addListener(onCommitted);
    api.webNavigation.onCompleted.addListener(onCompleted);
    api.webNavigation.onErrorOccurred.addListener(onError);
    this.uninstall = () => {
      api.tabs.onRemoved.removeListener?.(onRemoved);
      api.webNavigation.onCommitted.removeListener?.(onCommitted);
      api.webNavigation.onCompleted.removeListener?.(onCompleted);
      api.webNavigation.onErrorOccurred.removeListener?.(onError);
      this.uninstall = null;
    };
    return this.uninstall;
  }

  find(threadId: string, tabId?: string): ManagedTab | undefined {
    if (tabId !== undefined) return this.byKey.get(tabKey(threadId, tabId));
    const latest = this.latestByThread.get(threadId);
    return latest === undefined ? undefined : this.byKey.get(tabKey(threadId, latest));
  }

  findManagedTab(browserTabId: number): ManagedTab | undefined {
    return this.byBrowserTab.get(browserTabId);
  }

  browserTabIdFor(threadId: string, tabId: string): number | undefined {
    return this.byKey.get(tabKey(threadId, tabId))?.browserTabId;
  }

  emitHumanInput(browserTabId: number): void {
    const tab = this.byBrowserTab.get(browserTabId);
    if (tab === undefined || !this.allowedTabUrl(tab, tab.url)) return;
    this.options.emit({ threadId: tab.threadId, tabId: tab.tabId, event: "humanInput" });
  }

  async openTab(input: {
    readonly threadId: string;
    readonly tabId: string;
    readonly url?: string | undefined;
    readonly containerId?: string | undefined;
    readonly timeoutMs?: number | undefined;
  }): Promise<{ readonly url: string; readonly title: string }> {
    await this.close(input.threadId, input.tabId);
    const cookieStoreId = await this.resolveContainer(input.containerId);
    const created = await this.options.api.tabs.create({
      ...(input.url === undefined ? {} : { url: input.url }),
      active: false,
      cookieStoreId,
    });
    const browserTabId = created.id;
    if (browserTabId === undefined) {
      throw executionError("Firefox did not return an id for the new agent tab.");
    }
    const tab: ManagedTab = {
      threadId: input.threadId,
      tabId: input.tabId,
      browserTabId,
      cookieStoreId,
      agentOwned: true,
      url: created.url ?? input.url ?? null,
      title: created.title ?? null,
    };
    this.byKey.set(tabKey(tab.threadId, tab.tabId), tab);
    this.byBrowserTab.set(browserTabId, tab);
    this.latestByThread.set(tab.threadId, tab.tabId);
    // Wait for the first navigation so an immediate snapshot does not hit about:blank or a
    // document whose content script has not been injected yet.
    if (input.url !== undefined && created.status !== "complete") {
      await this.waitForLoad(browserTabId, input.timeoutMs ?? 30_000);
      const refreshed = await this.options.api.tabs.get(browserTabId).catch(() => undefined);
      if (refreshed?.url !== undefined) tab.url = refreshed.url;
      if (refreshed?.title !== undefined) tab.title = refreshed.title;
    }
    if (input.url !== undefined) {
      try {
        this.options.policy.checkUrl(tab.url);
      } catch (error) {
        this.forget(tab);
        await this.options.api.tabs.remove(tab.browserTabId).catch(() => undefined);
        throw error;
      }
    }
    await this.injectContent(tab);
    void this.groupTab(tab, created.windowId);
    return { url: tab.url ?? "", title: tab.title ?? "" };
  }

  async navigate(input: {
    readonly threadId: string;
    readonly tabId: string;
    readonly url: string;
    readonly timeoutMs?: number | undefined;
  }): Promise<{ readonly url: string; readonly title: string }> {
    const tab = this.requireTab(input.threadId, input.tabId);
    const waited = this.waitForLoad(tab.browserTabId, input.timeoutMs ?? 30_000);
    try {
      await this.options.api.tabs.update(tab.browserTabId, { url: input.url });
    } catch (error) {
      this.settleLoad(tab.browserTabId);
      throw error;
    }
    await waited;
    const refreshed = await this.options.api.tabs.get(tab.browserTabId).catch(() => undefined);
    tab.url = refreshed?.url ?? input.url;
    tab.title = refreshed?.title ?? tab.title;
    try {
      this.options.policy.checkUrl(tab.url);
    } catch (error) {
      await this.options.api.tabs
        .update(tab.browserTabId, { url: "about:blank" })
        .catch(() => undefined);
      tab.url = "about:blank";
      tab.title = null;
      throw error;
    }
    return { url: tab.url, title: tab.title ?? "" };
  }

  async close(threadId: string, tabId?: string): Promise<void> {
    const tab = this.find(threadId, tabId);
    if (tab === undefined) return;
    this.forget(tab);
    await this.options.api.tabs.remove(tab.browserTabId).catch(() => undefined);
    this.options.emit({
      threadId: tab.threadId,
      tabId: tab.tabId,
      event: "closed",
      ...(tab.url !== null && this.allowedTabUrl(tab, tab.url) ? { url: tab.url } : {}),
    });
  }

  async ensureContent(tab: ManagedTab): Promise<void> {
    await this.injectContent(tab);
  }

  requireTab(threadId: string, tabId: string): ManagedTab {
    const tab = this.byKey.get(tabKey(threadId, tabId));
    if (tab === undefined) {
      throw executionError("No bridge tab matches this thread and tab. Call preview_open first.", {
        tabNotFound: true,
      });
    }
    return tab;
  }

  async allContainers(): Promise<ContainerListing[]> {
    const identities = await this.options.api.contextualIdentities.query({});
    return identities.map((identity) => ({
      ...containerOf(identity),
      authorized: this.options.policy.isContainerAuthorized(identity.cookieStoreId),
    }));
  }

  async authorizedContainers(): Promise<BridgeContainer[]> {
    const identities = await this.options.api.contextualIdentities.query({});
    return identities
      .filter((identity) => this.options.policy.isContainerAuthorized(identity.cookieStoreId))
      .map(containerOf);
  }

  async ensureAgentContainer(): Promise<ContainerListing> {
    const identities = await this.options.api.contextualIdentities.query({});
    const existing = identities.find((identity) => identity.name === AGENT_CONTAINER_NAME);
    const identity =
      existing ??
      (await this.options.api.contextualIdentities.create({
        name: AGENT_CONTAINER_NAME,
        color: "blue",
        icon: "briefcase",
      }));
    this.options.policy.authorizeContainer(identity.cookieStoreId);
    return { ...containerOf(identity), authorized: true };
  }

  private async resolveContainer(containerId: string | undefined): Promise<string> {
    if (containerId !== undefined) {
      this.options.policy.requireContainer(containerId);
      return containerId;
    }
    const identities = await this.options.api.contextualIdentities.query({});
    const authorized = identities.filter((identity) =>
      this.options.policy.isContainerAuthorized(identity.cookieStoreId),
    );
    const agent = authorized.find((identity) => identity.name === AGENT_CONTAINER_NAME);
    if (agent !== undefined) return agent.cookieStoreId;
    const only = authorized.length === 1 ? authorized[0] : undefined;
    if (only !== undefined) return only.cookieStoreId;
    throw executionError(
      "This open request did not name a container. Create and check the T3 Agent container in the extension popup.",
      { containerRequired: true },
    );
  }

  private async groupTab(tab: ManagedTab, windowId: number | undefined): Promise<void> {
    const { api } = this.options;
    if (typeof api.tabs.group !== "function") return;
    try {
      const existing = this.groupByThread.get(tab.threadId);
      const groupId = await api.tabs.group({
        tabIds: [tab.browserTabId],
        ...(existing === undefined
          ? { createProperties: windowId === undefined ? {} : { windowId } }
          : { groupId: existing }),
      });
      this.groupByThread.set(tab.threadId, groupId);
      await api.tabGroups?.update(groupId, { title: `T3 · ${shortThreadId(tab.threadId)}` });
    } catch {
      // Tab groups are cosmetic and unavailable on some Firefox builds.
    }
  }

  private async injectContent(tab: ManagedTab): Promise<void> {
    try {
      await this.options.api.scripting.executeScript({
        target: { tabId: tab.browserTabId, allFrames: true },
        files: ["content.js"],
      });
      this.options.onContentReady?.(tab);
    } catch {
      // Injection retries on the next committed navigation.
    }
  }

  private waitForLoad(browserTabId: number, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        const set = this.loadWaiters.get(browserTabId);
        set?.delete(finish);
        if (set?.size === 0) this.loadWaiters.delete(browserTabId);
        resolve();
      };
      timer = setTimeout(finish, Math.max(1, timeoutMs));
      const set = this.loadWaiters.get(browserTabId) ?? new Set<() => void>();
      set.add(finish);
      this.loadWaiters.set(browserTabId, set);
    });
  }

  private settleLoad(browserTabId: number): void {
    const waiters = this.loadWaiters.get(browserTabId);
    if (waiters === undefined) return;
    for (const finish of waiters) finish();
  }

  private allowedTabUrl(tab: ManagedTab, url: string | null): boolean {
    return (
      !this.options.policy.isPaused &&
      this.options.policy.isContainerAuthorized(tab.cookieStoreId) &&
      this.options.policy.isUrlAllowed(url)
    );
  }

  private handleCommitted(details: WebNavigationDetails): void {
    if ((details.frameId ?? 0) !== 0) return;
    const tab = this.byBrowserTab.get(details.tabId);
    if (tab === undefined) return;
    tab.url = details.url;
    if (!this.allowedTabUrl(tab, details.url)) return;
    this.options.emit({
      threadId: tab.threadId,
      tabId: tab.tabId,
      event: "loading",
      url: details.url,
    });
    void this.injectContent(tab);
  }

  private handleCompleted(details: WebNavigationDetails): void {
    if ((details.frameId ?? 0) !== 0) return;
    const tab = this.byBrowserTab.get(details.tabId);
    if (tab === undefined) return;
    tab.url = details.url;
    if (!this.allowedTabUrl(tab, details.url)) {
      this.settleLoad(details.tabId);
      return;
    }
    this.options.emit({
      threadId: tab.threadId,
      tabId: tab.tabId,
      event: "navigated",
      url: details.url,
      ...(tab.title === null ? {} : { title: tab.title }),
    });
    void this.options.api.tabs
      .get(tab.browserTabId)
      .then((refreshed) => {
        tab.title = refreshed.title ?? tab.title;
      })
      .catch(() => undefined);
    this.settleLoad(details.tabId);
    this.options.onCapture?.(tab.threadId, tab.tabId);
  }

  private handleNavigationError(details: WebNavigationDetails): void {
    if ((details.frameId ?? 0) !== 0) return;
    const tab = this.byBrowserTab.get(details.tabId);
    if (tab === undefined) return;
    if (!this.allowedTabUrl(tab, details.url)) {
      this.settleLoad(details.tabId);
      return;
    }
    tab.url = details.url;
    this.options.emit({
      threadId: tab.threadId,
      tabId: tab.tabId,
      event: "loadFailed",
      url: details.url,
      code: -1,
      description: details.error ?? "The page failed to load.",
    });
    this.settleLoad(details.tabId);
  }

  private handleRemoved(browserTabId: number): void {
    const tab = this.byBrowserTab.get(browserTabId);
    if (tab === undefined) return;
    this.forget(tab);
    this.options.emit({
      threadId: tab.threadId,
      tabId: tab.tabId,
      event: "closed",
      ...(tab.url !== null && this.allowedTabUrl(tab, tab.url) ? { url: tab.url } : {}),
    });
  }

  private forget(tab: ManagedTab): void {
    this.byBrowserTab.delete(tab.browserTabId);
    this.byKey.delete(tabKey(tab.threadId, tab.tabId));
    if (this.latestByThread.get(tab.threadId) === tab.tabId) {
      this.latestByThread.delete(tab.threadId);
    }
    const hasOtherTabs = [...this.byKey.values()].some((other) => other.threadId === tab.threadId);
    if (!hasOtherTabs) this.groupByThread.delete(tab.threadId);
    this.options.onClosed?.(tab);
  }
}
