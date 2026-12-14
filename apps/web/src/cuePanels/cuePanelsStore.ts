import { useEffect, useSyncExternalStore } from "react";

import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary/target";

export interface CuePanelSummary {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly icon?: string;
  readonly updatedAt: string;
  readonly error?: string;
}

export interface CuePanelBundle extends CuePanelSummary {
  readonly html: string;
}

export interface CuePanelsState {
  readonly panelsDir: string | null;
  readonly revision: number;
  readonly panels: ReadonlyArray<CuePanelSummary>;
  readonly loaded: boolean;
}

const INITIAL_STATE: CuePanelsState = {
  panelsDir: null,
  revision: 0,
  panels: [],
  loaded: false,
};

let state: CuePanelsState = INITIAL_STATE;
const listeners = new Set<() => void>();
let subscriberCount = 0;
let stopEventStream: (() => void) | null = null;
let fetchInFlight: Promise<void> | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

async function buildAuthorizedRequestInit(signal?: AbortSignal): Promise<RequestInit> {
  const headers: Record<string, string> = {};
  let credentials: RequestCredentials = "include";
  if (typeof window !== "undefined" && window.desktopBridge !== undefined) {
    credentials = "omit";
    try {
      const token = await readDesktopPrimaryBearerToken();
      if (token) headers.Authorization = `Bearer ${token}`;
    } catch {}
  }
  return {
    headers,
    credentials,
    ...(signal ? { signal } : {}),
  };
}

export async function refreshCuePanels(): Promise<void> {
  if (typeof window === "undefined") return;
  if (fetchInFlight) return fetchInFlight;
  fetchInFlight = (async () => {
    try {
      const url = resolvePrimaryEnvironmentHttpUrl("/api/cue/panels");
      const init = await buildAuthorizedRequestInit();
      const response = await fetch(url, init);
      if (!response.ok) return;
      const data = (await response.json()) as {
        panelsDir?: unknown;
        revision?: unknown;
        panels?: unknown;
      };
      if (!Array.isArray(data.panels)) return;
      state = {
        panelsDir: typeof data.panelsDir === "string" ? data.panelsDir : null,
        revision: typeof data.revision === "number" ? data.revision : state.revision + 1,
        panels: data.panels as CuePanelSummary[],
        loaded: true,
      };
      emit();
    } catch {
      // Server may be offline or on an older build without /api/cue/panels.
    } finally {
      fetchInFlight = null;
    }
  })();
  return fetchInFlight;
}

export async function fetchCuePanelBundle(
  panelId: string,
  signal?: AbortSignal,
): Promise<CuePanelBundle | null> {
  if (typeof window === "undefined") return null;
  try {
    const url = resolvePrimaryEnvironmentHttpUrl(`/api/cue/panels/${encodeURIComponent(panelId)}`);
    const init = await buildAuthorizedRequestInit(signal);
    const response = await fetch(url, init);
    if (!response.ok) return null;
    return (await response.json()) as CuePanelBundle;
  } catch {
    return null;
  }
}

function startEventStream(): () => void {
  let cancelled = false;
  let controller: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const connect = async () => {
    if (cancelled) return;
    controller = new AbortController();
    try {
      const url = resolvePrimaryEnvironmentHttpUrl("/api/cue/panels/events");
      const init = await buildAuthorizedRequestInit(controller.signal);
      const response = await fetch(url, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string>),
          Accept: "text/event-stream",
        },
      });
      if (!response.ok || !response.body) {
        throw new Error(`SSE status ${response.status}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!cancelled) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes("\n\n")) {
          const chunks = buffer.split("\n\n");
          buffer = chunks.pop() ?? "";
          if (chunks.some((chunk) => chunk.includes("event: change") || chunk.includes("data:"))) {
            void refreshCuePanels();
          }
        }
      }
    } catch {
      // Reconnect quietly below unless cancelled.
    }
    if (!cancelled) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void connect();
      }, 4_000);
    }
  };

  void refreshCuePanels();
  void connect();

  return () => {
    cancelled = true;
    if (retryTimer !== null) clearTimeout(retryTimer);
    controller?.abort();
  };
}

export function getCuePanelsState(): CuePanelsState {
  return state;
}

export function subscribeCuePanels(listener: () => void): () => void {
  listeners.add(listener);
  subscriberCount += 1;
  if (subscriberCount === 1 && typeof window !== "undefined") {
    stopEventStream = startEventStream();
  }
  return () => {
    listeners.delete(listener);
    subscriberCount = Math.max(0, subscriberCount - 1);
    if (subscriberCount === 0 && stopEventStream) {
      stopEventStream();
      stopEventStream = null;
    }
  };
}

export function useCuePanelsState(): CuePanelsState {
  const snapshot = useSyncExternalStore(subscribeCuePanels, getCuePanelsState, () => INITIAL_STATE);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures initial panel snapshot loads once mounted on browser
  useEffect(() => {
    if (!snapshot.loaded) {
      void refreshCuePanels();
    }
  }, [snapshot.loaded]);
  return snapshot;
}
