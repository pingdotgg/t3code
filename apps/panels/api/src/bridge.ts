import { newRowId } from "@/lib/utils";
import { useApiPanelStore } from "@/store/apiStore";
import { startSavedRequestsSync } from "@/store/savedRequests";
import type {
  ApiHeader,
  ApiHeaderInput,
  ApiRequestDraft,
  ApiRequestPayload,
  ApiRequestToolArgs,
  ApiRequestToolResult,
  ApiResponsePayload,
  BodyMode,
  ConnPanelBridgeConfig,
  ConnPanelContext,
  ConnPanelTheme,
  KeyValueRow,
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

  // On a cold mount CEF can invoke a tool before it delivers the owning thread.
  let contextReceived: (() => void) | undefined;
  const contextReady =
    bridgeUrl && !ownerKey && window.location.pathname?.startsWith("/panels/api-addon/")
      ? new Promise<void>((resolve) => {
          contextReceived = resolve;
        })
      : undefined;

  // 2. Register window.__connPanel host API
  const api = {
    setContext(context: ConnPanelContext) {
      useApiPanelStore.getState().setContext(context);
      contextReceived?.();
    },
    setTheme(theme: ConnPanelTheme) {
      applyTheme(theme);
    },
    setBridge(bridge: ConnPanelBridgeConfig) {
      useApiPanelStore.getState().setBridge(bridge);
    },
    async handleToolCall(tool: string, args: unknown) {
      if (contextReady) await contextReady;
      return handleToolCall(tool, args);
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

  // 4. Load the shown project's saved requests and save edits back through the host's bridge
  startSavedRequestsSync();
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

function isBodyMode(value: unknown): value is BodyMode {
  return value === "none" || value === "json" || value === "raw" || value === "form";
}

function normalizeToolHeaders(headers: ApiHeaderInput | undefined): KeyValueRow[] | undefined {
  if (headers === undefined) return undefined;
  if (Array.isArray(headers)) {
    return headers
      .filter((row): row is { name: string; value: string; enabled?: boolean } =>
        Boolean(row && typeof row.name === "string"),
      )
      .map((row) => ({
        id: newRowId(),
        name: row.name,
        value: typeof row.value === "string" ? row.value : String(row.value ?? ""),
        enabled: row.enabled !== false,
      }));
  }
  if (headers && typeof headers === "object") {
    return Object.entries(headers).map(([name, value]) => ({
      id: newRowId(),
      name,
      value: typeof value === "string" ? value : String(value ?? ""),
      enabled: true,
    }));
  }
  return undefined;
}

export async function handleToolCall(
  tool: string,
  rawArgs: unknown,
): Promise<ApiRequestToolResult> {
  if (tool !== "api_request") {
    throw new Error(`Unknown tool: ${tool}`);
  }
  if (!rawArgs || typeof rawArgs !== "object") {
    throw new Error("api_request requires an arguments object");
  }
  const args = rawArgs as Partial<ApiRequestToolArgs>;
  const url = typeof args.url === "string" ? args.url.trim() : "";
  if (!url) {
    throw new Error("api_request requires a non-empty url");
  }

  const method =
    typeof args.method === "string" && args.method.trim() !== ""
      ? args.method.trim().toUpperCase()
      : "GET";
  const headers = normalizeToolHeaders(args.headers);

  let body: string;
  let bodyMode: BodyMode;
  if (args.body === undefined || args.body === null) {
    body = "";
    bodyMode = isBodyMode(args.bodyMode) ? args.bodyMode : "none";
  } else if (typeof args.body === "string") {
    body = args.body;
    bodyMode = isBodyMode(args.bodyMode) ? args.bodyMode : body !== "" ? "json" : "none";
  } else {
    body = JSON.stringify(args.body, null, 2);
    bodyMode = isBodyMode(args.bodyMode) ? args.bodyMode : "json";
  }

  const store = useApiPanelStore.getState();
  const { tabId, draft } = store.applyAgentRequest({
    method,
    url,
    headers,
    bodyMode,
    body,
  });

  if (args.send === false) {
    return {
      populated: true,
      url: draft.url,
      method: draft.method,
    };
  }

  const prev = useApiPanelStore.getState().results[tabId];
  useApiPanelStore.getState().setResult(tabId, {
    response: prev?.response ?? null,
    sending: true,
    via: prev?.via ?? null,
  });

  const outcome = await sendApiRequest(draft);
  useApiPanelStore.getState().setResult(tabId, {
    response: outcome.response,
    sending: false,
    via: outcome.via,
  });

  return {
    status: outcome.response.status,
    statusText: outcome.response.statusText,
    url: outcome.response.url,
    headers: outcome.response.headers,
    body: outcome.response.body,
    durationMs: outcome.response.durationMs,
    size: outcome.response.size,
    error: outcome.response.error,
  };
}

/** Sends the active owner's selected draft, read from the store at call time so a draft an
 * agent just prepared is the one sent. Skips an empty URL and a draft already in flight. */
export async function sendActiveDraft(): Promise<boolean> {
  const state = useApiPanelStore.getState();
  const bucket = state.byOwner[state.activeOwnerKey];
  const draft = bucket?.tabs.find((tab) => tab.id === bucket.activeTabId) ?? bucket?.tabs[0];
  if (!draft || draft.url.trim() === "") return false;
  const previous = state.results[draft.id];
  if (previous?.sending) return false;
  state.setResult(draft.id, {
    response: previous?.response ?? null,
    sending: true,
    via: previous?.via ?? null,
  });
  const outcome = await sendApiRequest(draft);
  useApiPanelStore.getState().setResult(draft.id, {
    response: outcome.response,
    sending: false,
    via: outcome.via,
  });
  return true;
}

/** The host's send shortcut (⌘↵ / Ctrl+↵), captured on `target` before any focused control,
 * so a focused menu row (Delete, a method) never also acts on the keypress. A held key's
 * repeats are swallowed. Returns the cleanup. */
export function installSendShortcut(target: EventTarget, send: () => unknown): () => void {
  const onKeyDown = (event: Event) => {
    const key = event as KeyboardEvent;
    if (key.key !== "Enter" || !(key.metaKey || key.ctrlKey) || key.isComposing) return;
    key.preventDefault();
    key.stopImmediatePropagation();
    if (!key.repeat) void send();
  };
  target.addEventListener("keydown", onKeyDown, true);
  return () => target.removeEventListener("keydown", onKeyDown, true);
}
