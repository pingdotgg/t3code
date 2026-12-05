/**
 * Per-tab network inspection state. Pure and transport-agnostic: a desktop CDP
 * hook feeds it, the React panel renders it, and no page event owns its lifetime.
 */

export interface NetworkRequestRecord {
  readonly id: string;
  readonly url: string;
  readonly method: string;
  readonly status: number | null;
  readonly startTimeMs: number;
  readonly durationMs: number | null;
  readonly resourceType: string | undefined;
  readonly error: string | undefined;
}

export interface ResponseOverride {
  readonly id: string;
  /** Exact URL, or a glob where `*` spans any characters and `?` spans one. */
  readonly urlPattern: string;
  readonly body: string;
  readonly status: number;
  readonly contentType: string;
  readonly enabled: boolean;
}

export interface TabNetworkState {
  readonly requests: ReadonlyArray<NetworkRequestRecord>;
  readonly overrides: ReadonlyArray<ResponseOverride>;
}

export const MAX_LOGGED_REQUESTS = 500;
export const emptyTabNetworkState: TabNetworkState = { requests: [], overrides: [] };

export interface RequestPatch {
  readonly status?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly error?: string | undefined;
}

export function addRequest(
  state: TabNetworkState,
  request: NetworkRequestRecord,
): TabNetworkState {
  const requests = [...state.requests, request];
  return {
    ...state,
    requests:
      requests.length > MAX_LOGGED_REQUESTS
        ? requests.slice(requests.length - MAX_LOGGED_REQUESTS)
        : requests,
  };
}

export function updateRequest(
  state: TabNetworkState,
  id: string,
  patch: RequestPatch,
): TabNetworkState {
  return {
    ...state,
    requests: state.requests.map((request) =>
      request.id === id
        ? {
            ...request,
            status: patch.status ?? request.status,
            durationMs: patch.durationMs ?? request.durationMs,
            error: patch.error ?? request.error,
          }
        : request,
    ),
  };
}

/** Navigation and refresh must never call this: overrides outlive page loads. */
export function clearRequests(state: TabNetworkState): TabNetworkState {
  return { ...state, requests: [] };
}

export function addOverride(state: TabNetworkState, override: ResponseOverride): TabNetworkState {
  if (override.urlPattern.trim().length === 0) return state;
  return {
    ...state,
    overrides: [
      ...state.overrides.filter((existing) => existing.id !== override.id),
      override,
    ],
  };
}

export function removeOverride(state: TabNetworkState, id: string): TabNetworkState {
  if (!state.overrides.some((override) => override.id === id)) return state;
  return { ...state, overrides: state.overrides.filter((override) => override.id !== id) };
}

export function toggleOverride(state: TabNetworkState, id: string): TabNetworkState {
  if (!state.overrides.some((override) => override.id === id)) return state;
  return {
    ...state,
    overrides: state.overrides.map((override) =>
      override.id === id ? { ...override, enabled: !override.enabled } : override,
    ),
  };
}

export function urlMatchesPattern(pattern: string, url: string): boolean {
  const trimmed = pattern.trim();
  if (trimmed.length === 0) return false;
  if (!trimmed.includes("*") && !trimmed.includes("?")) return trimmed === url;
  let source = "^";
  for (const character of trimmed) {
    if (character === "*") source += "[\\s\\S]*";
    else if (character === "?") source += "[\\s\\S]";
    else source += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${source}$`).test(url);
}

/**
 * Exact patterns beat globs; among globs the longest pattern wins. Equal scores
 * keep insertion order, so the result is deterministic and needs no clock.
 */
export function matchOverride(
  state: TabNetworkState,
  url: string,
): ResponseOverride | undefined {
  const candidates = state.overrides.filter(
    (override) => override.enabled && urlMatchesPattern(override.urlPattern, url),
  );
  return candidates.reduce<ResponseOverride | undefined>((best, candidate) => {
    if (best === undefined) return candidate;
    const bestExact = best.urlPattern.trim() === url ? 1 : 0;
    const candidateExact = candidate.urlPattern.trim() === url ? 1 : 0;
    if (candidateExact !== bestExact) return candidateExact > bestExact ? candidate : best;
    return candidate.urlPattern.trim().length > best.urlPattern.trim().length ? candidate : best;
  }, undefined);
}

export interface TabNetworkSession {
  readonly tabId: string;
  getState(): TabNetworkState;
  recordRequest(
    input: Omit<NetworkRequestRecord, "id"> & { readonly id?: string },
  ): string;
  updateRequest(id: string, patch: RequestPatch): void;
  clearRequests(): void;
  addOverride(
    input: Omit<ResponseOverride, "id" | "enabled"> & { readonly enabled?: boolean },
  ): ResponseOverride;
  removeOverride(id: string): boolean;
  toggleOverride(id: string): boolean;
  matchOverride(url: string): ResponseOverride | undefined;
}

export function createTabNetworkSession(
  tabId: string,
  initial: TabNetworkState = emptyTabNetworkState,
): TabNetworkSession {
  let state = initial;
  let requestSequence = 0;
  let overrideSequence = 0;

  return {
    tabId,
    getState: () => state,
    recordRequest: (input) => {
      requestSequence += 1;
      const id = input.id ?? `req-${tabId}-${requestSequence}`;
      state = addRequest(state, { ...input, id });
      return id;
    },
    updateRequest: (id, patch) => {
      state = updateRequest(state, id, patch);
    },
    clearRequests: () => {
      state = clearRequests(state);
    },
    addOverride: (input) => {
      overrideSequence += 1;
      const override: ResponseOverride = {
        ...input,
        id: `override-${tabId}-${overrideSequence}`,
        enabled: input.enabled ?? true,
      };
      state = addOverride(state, override);
      return override;
    },
    removeOverride: (id) => {
      const existed = state.overrides.some((override) => override.id === id);
      state = removeOverride(state, id);
      return existed;
    },
    toggleOverride: (id) => {
      const existed = state.overrides.some((override) => override.id === id);
      state = toggleOverride(state, id);
      return existed;
    },
    matchOverride: (url) => matchOverride(state, url),
  };
}

export interface NetworkInspectionRegistry {
  session(tabId: string): TabNetworkSession;
  has(tabId: string): boolean;
  dispose(tabId: string): boolean;
  tabIds(): ReadonlyArray<string>;
}

/**
 * One registry per browser session, owned above the page lifecycle. Disposing a
 * tab drops its overrides; navigating or refreshing a tab does not.
 */
export function createNetworkInspectionRegistry(): NetworkInspectionRegistry {
  const sessions = new Map<string, TabNetworkSession>();
  return {
    session: (tabId) => {
      let session = sessions.get(tabId);
      if (session === undefined) {
        session = createTabNetworkSession(tabId);
        sessions.set(tabId, session);
      }
      return session;
    },
    has: (tabId) => sessions.has(tabId),
    dispose: (tabId) => sessions.delete(tabId),
    tabIds: () => Array.from(sessions.keys()),
  };
}
