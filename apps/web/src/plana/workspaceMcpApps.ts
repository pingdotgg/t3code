import { useSyncExternalStore } from "react";

export interface WorkspaceMcpAppPage {
  readonly slug: string;
  readonly label: string;
  readonly section: string;
  readonly icon: string;
  readonly badge?: string;
  readonly hasSidebarItems?: boolean;
  readonly uri: string;
  readonly mimeType: "text/html;profile=mcp-app";
}

export interface WorkspaceMcpAppSidebarItem {
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly uri: string;
}

export interface WorkspaceMcpActiveItem {
  readonly appSlug: string;
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly uri: string;
}

export interface WorkspaceMcpAppsStatus {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly host: string;
  readonly discoveredSlugs: ReadonlyArray<string>;
  readonly lastFetchedAt: number;
  readonly error?: string;
}

export interface WorkspaceMcpAppsState {
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly eventsConnected: boolean;
  readonly pages: ReadonlyArray<WorkspaceMcpAppPage>;
  readonly sidebarItemsBySlug: Readonly<Record<string, ReadonlyArray<WorkspaceMcpAppSidebarItem>>>;
  readonly hiddenSlugs: ReadonlyArray<string>;
  readonly status: WorkspaceMcpAppsStatus | null;
  readonly activeItem: WorkspaceMcpActiveItem | null;
  readonly error: string | null;
}

const HIDDEN_STORAGE_KEY = "plana.hiddenWorkspaceMcpApps";
const UI_LINK_RE = /^ui:\/\/[^/]+\/([^/]+)(?:\/items\/([^/?#]+)|\/index\.html)?/i;

export function parseWorkspaceMcpUiLink(
  url: string,
): { readonly slug: string; readonly itemId: string | null } | null {
  const match = UI_LINK_RE.exec(url);
  if (!match?.[1]) return null;
  return {
    slug: decodeURIComponent(match[1]),
    itemId: match[2] ? decodeURIComponent(match[2]) : null,
  };
}

function readHiddenSlugs(): ReadonlyArray<string> {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(HIDDEN_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function writeHiddenSlugs(slugs: ReadonlyArray<string>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(HIDDEN_STORAGE_KEY, JSON.stringify(slugs));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

let state: WorkspaceMcpAppsState = {
  loading: false,
  loaded: false,
  eventsConnected: false,
  pages: [],
  sidebarItemsBySlug: {},
  hiddenSlugs: readHiddenSlugs(),
  status: null,
  activeItem: null,
  error: null,
};

const listeners = new Set<() => void>();
let inFlightFetch: Promise<void> | null = null;
let eventsSubscribed = false;

function setState(updater: (prev: WorkspaceMcpAppsState) => WorkspaceMcpAppsState) {
  state = updater(state);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getWorkspaceMcpAppsSnapshot(): WorkspaceMcpAppsState {
  return state;
}

function getSnapshot(): WorkspaceMcpAppsState {
  return state;
}

function ensureEventsSubscribed() {
  if (eventsSubscribed || typeof window === "undefined" || typeof EventSource === "undefined") {
    return;
  }
  eventsSubscribed = true;
  const source = new EventSource("/api/workspace-mcp-apps/events");
  source.addEventListener("open", () => {
    setState((prev) => (prev.eventsConnected ? prev : { ...prev, eventsConnected: true }));
  });
  source.addEventListener("error", () => {
    setState((prev) => (prev.eventsConnected ? { ...prev, eventsConnected: false } : prev));
  });
  source.addEventListener("message", (event) => {
    try {
      const parsed = JSON.parse(event.data as string) as { type?: string };
      if (parsed.type === "connected") {
        setState((prev) => (prev.eventsConnected ? prev : { ...prev, eventsConnected: true }));
      } else if (parsed.type === "resources_changed") {
        void fetchWorkspaceMcpApps(true);
      }
    } catch {
      // Ignore malformed SSE payload.
    }
  });
}

export async function fetchWorkspaceMcpApps(refresh = false): Promise<void> {
  if (inFlightFetch && !refresh) return inFlightFetch;
  setState((prev) => ({ ...prev, loading: true, error: null }));
  const req = (async () => {
    try {
      const res = await fetch(`/api/workspace-mcp-apps/pages${refresh ? "?refresh=1" : ""}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as {
        pages: Array<WorkspaceMcpAppPage>;
        sidebarItemsBySlug: Record<string, Array<WorkspaceMcpAppSidebarItem>>;
        status: WorkspaceMcpAppsStatus;
      };
      if (data.status.configured) {
        ensureEventsSubscribed();
      }
      setState((prev) => {
        let nextActiveItem = prev.activeItem;
        if (nextActiveItem) {
          const updated = (data.sidebarItemsBySlug[nextActiveItem.appSlug] ?? []).find(
            (item) => item.id === nextActiveItem!.id,
          );
          if (updated) {
            nextActiveItem = {
              appSlug: nextActiveItem.appSlug,
              id: updated.id,
              label: updated.label,
              ...(updated.subtitle ? { subtitle: updated.subtitle } : {}),
              ...(updated.badge ? { badge: updated.badge } : {}),
              uri: updated.uri,
            };
          }
        }
        return {
          ...prev,
          loading: false,
          loaded: true,
          pages: data.pages,
          sidebarItemsBySlug: data.sidebarItemsBySlug,
          status: data.status,
          activeItem: nextActiveItem,
          error: null,
        };
      });
    } catch (err) {
      setState((prev) => ({
        ...prev,
        loading: false,
        loaded: true,
        error: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      inFlightFetch = null;
    }
  })();
  inFlightFetch = req;
  return req;
}

export function setWorkspaceMcpAppVisible(slug: string, visible: boolean): void {
  setState((prev) => {
    const next = visible
      ? prev.hiddenSlugs.filter((item) => item !== slug)
      : prev.hiddenSlugs.includes(slug)
        ? prev.hiddenSlugs
        : [...prev.hiddenSlugs, slug];
    writeHiddenSlugs(next);
    return { ...prev, hiddenSlugs: next };
  });
}

export function setActiveWorkspaceMcpItem(
  appSlug: string,
  item: WorkspaceMcpAppSidebarItem | null,
): void {
  setState((prev) => ({
    ...prev,
    activeItem: item
      ? {
          appSlug,
          id: item.id,
          label: item.label,
          ...(item.subtitle ? { subtitle: item.subtitle } : {}),
          ...(item.badge ? { badge: item.badge } : {}),
          uri: item.uri,
        }
      : null,
  }));
}

export function clearActiveWorkspaceMcpItem(): void {
  setState((prev) => ({ ...prev, activeItem: null }));
}

export function useWorkspaceMcpAppsState(): WorkspaceMcpAppsState {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  if (!snap.loaded && !snap.loading && typeof window !== "undefined") {
    void fetchWorkspaceMcpApps(false);
  }
  return snap;
}
