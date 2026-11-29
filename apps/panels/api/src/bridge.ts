import { useApiPanelStore } from "@/store/apiStore";
import type {
  ApiHeader,
  ApiRequestDraft,
  ApiRequestPayload,
  ApiResponsePayload,
  ConnPanelBridgeConfig,
  ConnPanelContext,
  ConnPanelTheme,
} from "@/types";

export function applyTheme(theme: ConnPanelTheme): void {
  const root = document.documentElement;
  root.dataset.appearance = theme.appearance;
  root.classList.toggle("dark", theme.appearance === "dark");
  root.style.colorScheme = theme.appearance;
  for (const [rawKey, value] of Object.entries(theme.vars)) {
    const key = rawKey.startsWith("--") ? rawKey : `--${rawKey}`;
    root.style.setProperty(key, value);
  }
}

export function bootstrapConnPanel(): void {
  // 1. Read optional bridge config from URL query params (?bridge=...&token=...)
  const params = new URLSearchParams(window.location.search);
  const bridgeUrl = params.get("bridge");
  const bridgeToken = params.get("token");
  if (bridgeUrl) {
    useApiPanelStore.getState().setBridge({
      url: bridgeUrl,
      token: bridgeToken ?? "",
    });
  }
  const ownerKey = params.get("ownerKey");
  if (ownerKey) {
    useApiPanelStore.getState().setContext({
      ownerKey,
      threadId: params.get("threadId"),
      projectId: params.get("projectId"),
      workspaceRoot: params.get("workspaceRoot"),
    });
  }

  // 2. Register window.__connPanel host API
  const api = {
    setContext(context: ConnPanelContext) {
      useApiPanelStore.getState().setContext(context);
    },
    setTheme(theme: ConnPanelTheme) {
      applyTheme(theme);
    },
    setBridge(bridge: ConnPanelBridgeConfig) {
      useApiPanelStore.getState().setBridge(bridge);
    },
  };
  window.__connPanel = api;

  // 3. Drain any calls queued by the host before the module script executed
  const pending = window.__connPanelPending;
  if (Array.isArray(pending) && pending.length > 0) {
    window.__connPanelPending = [];
    for (const item of pending) {
      if (item.type === "bridge") api.setBridge(item.payload);
      else if (item.type === "theme") api.setTheme(item.payload);
      else if (item.type === "context") api.setContext(item.payload);
    }
  }
}

function failedResponse(url: string, error: unknown, durationMs = 0): ApiResponsePayload {
  return {
    error: error instanceof Error ? error.message : String(error),
    status: 0,
    statusText: "",
    url,
    headers: [],
    body: "",
    bodyEncoding: "text",
    size: 0,
    truncated: false,
    durationMs,
  };
}

export function buildRequestPayload(draft: ApiRequestDraft): ApiRequestPayload {
  let targetUrl = draft.url.trim();
  const headers: ApiHeader[] = draft.headers
    .filter((row) => row.enabled && row.name.trim() !== "")
    .map((row) => ({ name: row.name.trim(), value: row.value }));

  const hasHeader = (name: string) =>
    headers.some((header) => header.name.toLowerCase() === name.toLowerCase());

  // Apply Auth config without overwriting an explicit manual header.
  const { auth } = draft;
  if (auth.type === "bearer" && auth.token.trim() !== "" && !hasHeader("authorization")) {
    headers.push({ name: "Authorization", value: `Bearer ${auth.token.trim()}` });
  } else if (
    auth.type === "basic" &&
    (auth.username !== "" || auth.password !== "") &&
    !hasHeader("authorization")
  ) {
    const encoded = btoa(`${auth.username}:${auth.password}`);
    headers.push({ name: "Authorization", value: `Basic ${encoded}` });
  } else if (auth.type === "apikey" && auth.apiKeyName.trim() !== "") {
    if (auth.apiKeyIn === "header" && !hasHeader(auth.apiKeyName.trim())) {
      headers.push({ name: auth.apiKeyName.trim(), value: auth.apiKeyValue });
    } else if (auth.apiKeyIn === "query" && targetUrl !== "") {
      try {
        const parsed = new URL(targetUrl);
        parsed.searchParams.set(auth.apiKeyName.trim(), auth.apiKeyValue);
        targetUrl = parsed.toString();
      } catch {
        // Leave malformed URL for the sender to report cleanly.
      }
    }
  }

  const bodyless = draft.method === "GET" || draft.method === "HEAD";
  const body = !bodyless && draft.bodyMode !== "none" && draft.body !== "" ? draft.body : null;

  if (body !== null && !hasHeader("content-type")) {
    if (draft.bodyMode === "json") {
      headers.push({ name: "Content-Type", value: "application/json" });
    } else if (draft.bodyMode === "form") {
      headers.push({ name: "Content-Type", value: "application/x-www-form-urlencoded" });
    }
  }

  return {
    method: draft.method,
    url: targetUrl,
    headers,
    body,
  };
}

export async function sendApiRequest(
  draft: ApiRequestDraft,
): Promise<{ response: ApiResponsePayload; via: "bridge" | "fetch" }> {
  const payload = buildRequestPayload(draft);
  const bridge = useApiPanelStore.getState().bridge;

  if (bridge?.url) {
    try {
      const res = await fetch(`${bridge.url}/api/send`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bridge.token}`,
        },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      if (!res.ok) {
        let message = `Bridge error (${res.status})`;
        try {
          const parsed = JSON.parse(text) as { error?: string };
          if (parsed.error) message = parsed.error;
        } catch {
          if (text.trim()) message = text.trim();
        }
        return { response: failedResponse(payload.url, message), via: "bridge" };
      }
      const parsed = JSON.parse(text) as ApiResponsePayload;
      return { response: parsed, via: "bridge" };
    } catch (error) {
      return { response: failedResponse(payload.url, error), via: "bridge" };
    }
  }

  // Standalone browser fallback when no Conn bridge is configured.
  const started = performance.now();
  try {
    const headerInit: Record<string, string> = {};
    for (const h of payload.headers) {
      headerInit[h.name] = h.value;
    }
    const res = await fetch(payload.url, {
      method: payload.method,
      headers: headerInit,
      body: payload.body ?? undefined,
    });
    const rawBody = await res.text();
    const durationMs = Math.round((performance.now() - started) * 10) / 10;
    const responseHeaders: ApiHeader[] = [];
    res.headers.forEach((value, name) => {
      responseHeaders.push({ name, value });
    });
    const size = new TextEncoder().encode(rawBody).byteLength;
    return {
      via: "fetch",
      response: {
        error: null,
        status: res.status,
        statusText: res.statusText,
        url: res.url || payload.url,
        headers: responseHeaders,
        body: rawBody,
        bodyEncoding: "text",
        size,
        truncated: false,
        durationMs,
      },
    };
  } catch (error) {
    const durationMs = Math.round((performance.now() - started) * 10) / 10;
    return { response: failedResponse(payload.url, error, durationMs), via: "fetch" };
  }
}
