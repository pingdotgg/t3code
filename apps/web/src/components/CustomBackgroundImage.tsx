import { useEffect } from "react";

const API_PREFIX = "/__t3_background";

interface BackgroundState {
  readonly url: string | null;
  readonly filename: string | null;
  readonly updatedAt: number | null;
  readonly folder: string | null;
}

function resolveApiBase(): string {
  if (typeof window === "undefined") return API_PREFIX;
  if (window.location.protocol === "http:" || window.location.protocol === "https:") {
    return API_PREFIX;
  }
  const devPort = (import.meta.env.VITE_KANBAN_DEV_PORT as string | undefined)?.trim() || "5733";
  return `http://127.0.0.1:${devPort}${API_PREFIX}`;
}

export function CustomBackgroundImage() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to the local background-image folder watcher via SSE and expose the active URL on <html>.
  useEffect(() => {
    let cancelled = false;
    let source: EventSource | null = null;
    const apiBase = resolveApiBase();

    const apply = (state: BackgroundState | null) => {
      if (cancelled) return;
      const resolvedUrl =
        state?.url && state.url.startsWith("/") && apiBase !== API_PREFIX
          ? `${apiBase.slice(0, -API_PREFIX.length)}${state.url}`
          : (state?.url ?? null);
      if (resolvedUrl) {
        document.documentElement.dataset.customBackground = "true";
        document.documentElement.style.setProperty("--custom-bg-image", `url("${resolvedUrl}")`);
      } else {
        delete document.documentElement.dataset.customBackground;
        document.documentElement.style.removeProperty("--custom-bg-image");
      }
    };

    void fetch(`${apiBase}/current`)
      .then(async (res) => {
        if (!res.ok) return;
        apply((await res.json()) as BackgroundState);
      })
      .catch(() => {
        // Ignore when running as a static build without Vite middleware.
      });

    try {
      source = new EventSource(`${apiBase}/events`);
      source.addEventListener("background", (event) => {
        try {
          apply(JSON.parse((event as MessageEvent<string>).data) as BackgroundState);
        } catch {
          // Ignore malformed event payloads.
        }
      });
    } catch {
      // Ignore if SSE is unavailable.
    }

    return () => {
      cancelled = true;
      source?.close();
      delete document.documentElement.dataset.customBackground;
      document.documentElement.style.removeProperty("--custom-bg-image");
    };
  }, []);

  return null;
}
