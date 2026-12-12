declare namespace chrome {
  namespace tabs {
    export interface Tab {
      readonly id?: number;
      readonly windowId?: number;
      readonly active?: boolean;
      readonly url?: string;
      readonly pendingUrl?: string;
      readonly title?: string;
      readonly openerTabId?: number;
      readonly groupId?: number;
    }
  }
  namespace storage {
    export interface StorageArea {
      get(keys?: string | ReadonlyArray<string> | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | ReadonlyArray<string>): Promise<void>;
    }
  }
  namespace windows {
    export interface Window {
      readonly id?: number;
      readonly incognito?: boolean;
      readonly focused?: boolean;
      readonly tabs?: Array<tabs.Tab>;
    }
  }
  namespace declarativeNetRequest {
    export interface Rule {
      id: number;
      priority?: number;
      action: { type: string };
      condition: Record<string, unknown>;
    }
  }
}

declare const chrome: {
  readonly runtime: {
    readonly id?: string;
    readonly lastError: { readonly message?: string } | undefined;
    getPlatformInfo(): Promise<{ readonly os: string; readonly arch?: string }>;
    sendMessage(message: unknown, callback?: (response: unknown) => void): void;
    readonly onInstalled: { addListener(listener: () => void): void };
    readonly onStartup: { addListener(listener: () => void): void };
    readonly onMessage: {
      addListener(
        listener: (
          message: Record<string, unknown>,
          sender: unknown,
          sendResponse: (response?: unknown) => void,
        ) => boolean | void,
      ): void;
    };
  };
  readonly action: {
    setBadgeText(details: { text: string }): Promise<void>;
    setBadgeBackgroundColor(details: { color: string }): Promise<void>;
    openPopup?(options?: { windowId?: number }): Promise<void>;
  };
  readonly storage: {
    readonly local: {
      get(keys?: string | ReadonlyArray<string> | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | ReadonlyArray<string>): Promise<void>;
    };
    readonly session: {
      get(keys?: string | ReadonlyArray<string> | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | ReadonlyArray<string>): Promise<void>;
    };
  };
  readonly alarms: {
    create(name: string, alarmInfo: { periodInMinutes?: number }): Promise<void>;
    readonly onAlarm: { addListener(listener: (alarm: { readonly name: string }) => void): void };
  };
  readonly idle?: {
    readonly onStateChanged?: { addListener(listener: (newState: string) => void): void };
  };
  readonly debugger: {
    attach(
      target: { readonly tabId?: number },
      requiredVersion: string,
      callback?: () => void,
    ): void;
    detach(target: { readonly tabId?: number }, callback?: () => void): void;
    sendCommand(
      target: { readonly tabId?: number },
      method: string,
      commandParams?: Record<string, unknown>,
      callback?: (result?: unknown) => void,
    ): void;
    readonly onEvent: {
      addListener(
        listener: (source: { readonly tabId?: number }, method: string, params?: unknown) => void,
      ): void;
    };
    readonly onDetach: {
      addListener(listener: (source: { readonly tabId?: number }, reason: string) => void): void;
    };
  };
  readonly tabs: {
    query(queryInfo: {
      active?: boolean;
      currentWindow?: boolean;
      lastFocusedWindow?: boolean;
      windowType?: string;
    }): Promise<Array<chrome.tabs.Tab>>;
    create(createProperties: {
      url?: string;
      windowId?: number;
      active?: boolean;
    }): Promise<chrome.tabs.Tab>;
    get(tabId: number): Promise<chrome.tabs.Tab>;
    update(
      tabId: number,
      updateProperties: { active?: boolean; autoDiscardable?: boolean; muted?: boolean },
    ): Promise<chrome.tabs.Tab>;
    remove(tabIds: number | ReadonlyArray<number>): Promise<void>;
    group(options: { tabIds: number | ReadonlyArray<number>; groupId?: number }): Promise<number>;
    ungroup(tabIds: number | ReadonlyArray<number>): Promise<void>;
    readonly onRemoved: { addListener(listener: (tabId: number) => void): void };
    readonly onCreated: { addListener(listener: (tab: chrome.tabs.Tab) => void): void };
    readonly onActivated: {
      addListener(
        listener: (activeInfo: { readonly tabId: number; readonly windowId: number }) => void,
      ): void;
    };
    readonly onUpdated: {
      addListener(
        listener: (
          tabId: number,
          changeInfo: {
            readonly groupId?: number;
            readonly url?: string;
            readonly title?: string;
          },
        ) => void,
      ): void;
    };
    captureVisibleTab?(
      windowId?: number,
      options?: { format?: "png" | "jpeg"; quality?: number },
    ): Promise<string>;
  };
  readonly windows: {
    create(createData: {
      url?: string;
      focused?: boolean;
      incognito?: boolean;
      type?: string;
      state?: string;
      width?: number;
      height?: number;
    }): Promise<chrome.windows.Window>;
    update(windowId: number, updateInfo: { focused?: boolean }): Promise<chrome.windows.Window>;
    get(windowId: number): Promise<chrome.windows.Window>;
    getLastFocused(queryOptions?: { windowTypes?: Array<string> }): Promise<chrome.windows.Window>;
    getAll(queryOptions?: { windowTypes?: Array<string> }): Promise<Array<chrome.windows.Window>>;
  };
  readonly tabGroups?: {
    update(groupId: number, updateProperties: { title?: string; color?: string }): Promise<unknown>;
  };
  readonly scripting: {
    executeScript<Args extends unknown[], Result>(injection: {
      target: { tabId: number };
      world?: "MAIN" | "ISOLATED";
      args?: Args;
      func: (...args: Args) => Result | Promise<Result>;
    }): Promise<Array<{ readonly result?: Result }>>;
  };
  readonly declarativeNetRequest: {
    readonly RuleActionType?: { readonly BLOCK: string };
    updateSessionRules(options: {
      addRules?: Array<chrome.declarativeNetRequest.Rule>;
      removeRuleIds?: Array<number>;
    }): Promise<void>;
    getSessionRules(): Promise<Array<chrome.declarativeNetRequest.Rule>>;
  };
};
