import { create } from "zustand";

import { applyQueryParamsToUrl, newRowId, parseQueryParamsFromUrl } from "@/lib/utils";
import type {
  ApiRequestDraft,
  ApiResult,
  AuthConfig,
  BodyMode,
  ConnPanelBridgeConfig,
  ConnPanelContext,
  KeyValueRow,
} from "@/types";

export const DEFAULT_OWNER_KEY = "standalone";

export function defaultAuth(): AuthConfig {
  return {
    type: "none",
    token: "",
    username: "",
    password: "",
    apiKeyName: "X-API-Key",
    apiKeyValue: "",
    apiKeyIn: "header",
  };
}

export function createDraft(seedUrl = ""): ApiRequestDraft {
  return {
    id: newRowId(),
    method: "GET",
    url: seedUrl,
    params: parseQueryParamsFromUrl(seedUrl),
    headers: [
      { id: newRowId(), name: "Accept", value: "application/json", enabled: true },
      { id: newRowId(), name: "X-Toolbar", value: "1", enabled: true },
    ],
    bodyMode: "json",
    body: "",
    auth: defaultAuth(),
  };
}

export interface OwnerBucket {
  readonly tabs: readonly ApiRequestDraft[];
  readonly activeTabId: string | null;
}

function createInitialBucket(): OwnerBucket {
  const first = createDraft();
  return {
    tabs: [first],
    activeTabId: first.id,
  };
}

interface ApiPanelState {
  readonly activeOwnerKey: string;
  readonly context: ConnPanelContext;
  readonly bridge: ConnPanelBridgeConfig | null;
  readonly byOwner: Readonly<Record<string, OwnerBucket>>;
  readonly results: Readonly<Record<string, ApiResult>>;

  readonly setContext: (context: ConnPanelContext) => void;
  readonly setBridge: (bridge: ConnPanelBridgeConfig | null) => void;
  readonly addTab: (ownerKey: string, draft?: ApiRequestDraft) => void;
  readonly duplicateTab: (ownerKey: string, tabId: string) => void;
  readonly selectTab: (ownerKey: string, tabId: string) => void;
  readonly closeTab: (ownerKey: string, tabId: string) => void;
  readonly updateTab: (
    ownerKey: string,
    tabId: string,
    patch: Partial<ApiRequestDraft>,
  ) => void;
  readonly updateUrl: (ownerKey: string, tabId: string, url: string) => void;
  readonly updateParams: (ownerKey: string, tabId: string, params: readonly KeyValueRow[]) => void;
  readonly setResult: (tabId: string, result: ApiResult) => void;
  readonly applyAgentRequest: (input: {
    readonly method: string;
    readonly url: string;
    readonly headers?: readonly KeyValueRow[];
    readonly bodyMode?: BodyMode;
    readonly body?: string;
  }) => { readonly ownerKey: string; readonly tabId: string; readonly draft: ApiRequestDraft };
}

function getBucket(byOwner: Readonly<Record<string, OwnerBucket>>, ownerKey: string): OwnerBucket {
  return byOwner[ownerKey] ?? createInitialBucket();
}

function updateBucket(
  state: ApiPanelState,
  ownerKey: string,
  updater: (bucket: OwnerBucket) => OwnerBucket,
): Pick<ApiPanelState, "byOwner"> {
  return {
    byOwner: {
      ...state.byOwner,
      [ownerKey]: updater(getBucket(state.byOwner, ownerKey)),
    },
  };
}

const initialStandaloneBucket = createInitialBucket();

export const useApiPanelStore = create<ApiPanelState>()((set) => ({
  activeOwnerKey: DEFAULT_OWNER_KEY,
  context: { ownerKey: DEFAULT_OWNER_KEY },
  bridge: null,
  byOwner: {
    [DEFAULT_OWNER_KEY]: initialStandaloneBucket,
  },
  results: {},

  setContext: (context) =>
    set((state) => {
      const ownerKey = context.ownerKey.trim() || DEFAULT_OWNER_KEY;
      const existing = state.byOwner[ownerKey];
      return {
        activeOwnerKey: ownerKey,
        context: { ...context, ownerKey },
        byOwner: existing
          ? state.byOwner
          : { ...state.byOwner, [ownerKey]: createInitialBucket() },
      };
    }),

  setBridge: (bridge) =>
    set({
      bridge:
        bridge && bridge.url.trim()
          ? { url: bridge.url.trim().replace(/\/+$/, ""), token: bridge.token }
          : null,
    }),

  addTab: (ownerKey, draft) =>
    set((state) => {
      const next = draft ?? createDraft();
      return updateBucket(state, ownerKey, (bucket) => ({
        tabs: [...bucket.tabs, next],
        activeTabId: next.id,
      }));
    }),

  duplicateTab: (ownerKey, tabId) =>
    set((state) =>
      updateBucket(state, ownerKey, (bucket) => {
        const source = bucket.tabs.find((tab) => tab.id === tabId);
        if (!source) return bucket;
        const copy: ApiRequestDraft = {
          ...source,
          id: newRowId(),
          params: source.params.map((row) => ({ ...row, id: newRowId() })),
          headers: source.headers.map((row) => ({ ...row, id: newRowId() })),
          auth: { ...source.auth },
        };
        return {
          tabs: [...bucket.tabs, copy],
          activeTabId: copy.id,
        };
      }),
    ),

  selectTab: (ownerKey, tabId) =>
    set((state) =>
      updateBucket(state, ownerKey, (bucket) => ({
        ...bucket,
        activeTabId: tabId,
      })),
    ),

  closeTab: (ownerKey, tabId) =>
    set((state) => {
      const { [tabId]: _removed, ...restResults } = state.results;
      return {
        ...updateBucket(state, ownerKey, (bucket) => {
          const index = bucket.tabs.findIndex((tab) => tab.id === tabId);
          if (index === -1) return bucket;
          const remaining = bucket.tabs.filter((tab) => tab.id !== tabId);
          if (remaining.length === 0) {
            return createInitialBucket();
          }
          const fallback = remaining[Math.min(index, remaining.length - 1)] ?? remaining[0];
          return {
            tabs: remaining,
            activeTabId: bucket.activeTabId === tabId ? fallback.id : bucket.activeTabId,
          };
        }),
        results: restResults,
      };
    }),

  updateTab: (ownerKey, tabId, patch) =>
    set((state) =>
      updateBucket(state, ownerKey, (bucket) => ({
        ...bucket,
        tabs: bucket.tabs.map((tab) => (tab.id === tabId ? { ...tab, ...patch, id: tab.id } : tab)),
      })),
    ),

  updateUrl: (ownerKey, tabId, url) =>
    set((state) =>
      updateBucket(state, ownerKey, (bucket) => ({
        ...bucket,
        tabs: bucket.tabs.map((tab) => {
          if (tab.id !== tabId) return tab;
          const disabledParams = tab.params.filter((row) => !row.enabled);
          const parsedParams = parseQueryParamsFromUrl(url);
          return {
            ...tab,
            url,
            params: [...parsedParams, ...disabledParams],
          };
        }),
      })),
    ),

  updateParams: (ownerKey, tabId, params) =>
    set((state) =>
      updateBucket(state, ownerKey, (bucket) => ({
        ...bucket,
        tabs: bucket.tabs.map((tab) =>
          tab.id === tabId
            ? {
                ...tab,
                params,
                url: applyQueryParamsToUrl(tab.url, params),
              }
            : tab,
        ),
      })),
    ),

  setResult: (tabId, result) =>
    set((state) => ({
      results: { ...state.results, [tabId]: result },
    })),

  applyAgentRequest: (input) => {
    let appliedOwnerKey = DEFAULT_OWNER_KEY;
    let appliedDraft: ApiRequestDraft | null = null;
    set((state) => {
      const ownerKey = state.activeOwnerKey.trim() || DEFAULT_OWNER_KEY;
      appliedOwnerKey = ownerKey;
      const bucket = getBucket(state.byOwner, ownerKey);
      const existing =
        bucket.tabs.find((tab) => tab.id === bucket.activeTabId) ?? bucket.tabs[0] ?? null;
      const base = existing ?? createDraft(input.url);
      const updated: ApiRequestDraft = {
        ...base,
        method: input.method,
        url: input.url,
        params: parseQueryParamsFromUrl(input.url),
        headers: input.headers ?? base.headers,
        bodyMode: input.bodyMode ?? base.bodyMode,
        body: input.body ?? base.body,
      };
      appliedDraft = updated;
      const nextTabs = existing
        ? bucket.tabs.map((tab) => (tab.id === updated.id ? updated : tab))
        : [...bucket.tabs, updated];
      return {
        byOwner: {
          ...state.byOwner,
          [ownerKey]: {
            tabs: nextTabs,
            activeTabId: updated.id,
          },
        },
      };
    });
    if (!appliedDraft) {
      throw new Error("Failed to populate API request draft");
    }
    const finalDraft: ApiRequestDraft = appliedDraft;
    return { ownerKey: appliedOwnerKey, tabId: finalDraft.id, draft: finalDraft };
  },
}));
