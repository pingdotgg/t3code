import type { AnyTool, ConnPanel, ToolCallEnv, ToolInput, ToolResult } from "./panel";
import type {
  ConnPanelApi,
  ConnPanelBridgeConfig,
  ConnPanelContext,
  ConnPanelPendingCall,
  ConnPanelTheme,
} from "./protocol";

export const STANDALONE_OWNER_KEY = "standalone";

export interface ConnHostState {
  /** `embedded` once Conn has pushed anything or passed context in the URL. */
  readonly mode: "standalone" | "embedded";
  readonly context: ConnPanelContext;
  readonly theme: ConnPanelTheme | null;
  readonly bridge: ConnPanelBridgeConfig | null;
}

export interface ConnPanelClient<T extends Record<string, AnyTool>> {
  getState(): ConnHostState;
  subscribe(listener: () => void): () => void;
  /** Runs a tool from the panel's own UI through the same validation and handler agents use. */
  call<K extends keyof T & string>(tool: K, input: ToolInput<T[K]>): Promise<ToolResult<T[K]>>;
  /** The object installed as `window.__connPanel`. */
  readonly api: ConnPanelApi;
}

export interface ConnectOptions {
  readonly window?: Window;
  /** Applies `setTheme` vars to `<html>`. Defaults to true. */
  readonly applyTheme?: boolean;
}

/** Same behaviour as the API panel's `applyTheme`: appearance class plus every CSS variable. */
export function applyConnTheme(theme: ConnPanelTheme, root: HTMLElement): void {
  root.dataset.appearance = theme.appearance;
  root.classList.toggle("dark", theme.appearance === "dark");
  root.style.colorScheme = theme.appearance;
  for (const [rawKey, value] of Object.entries(theme.vars)) {
    root.style.setProperty(rawKey.startsWith("--") ? rawKey : `--${rawKey}`, value);
  }
}

/**
 * Registers `window.__connPanel` and drains `window.__connPanelPending`. Call it before the first
 * React render: Conn may push theme, context and bridge before the module script runs, and it
 * gives `handleToolCall` five seconds to appear on a cold load.
 */
export function connectConnPanel<T extends Record<string, AnyTool>>(
  panel: ConnPanel<T>,
  options: ConnectOptions = {},
): ConnPanelClient<T> {
  const win = options.window ?? window;
  const listeners = new Set<() => void>();
  let state: ConnHostState = {
    mode: "standalone",
    context: { ownerKey: STANDALONE_OWNER_KEY },
    theme: null,
    bridge: null,
  };
  const update = (patch: Partial<ConnHostState>) => {
    state = { ...state, ...patch, mode: "embedded" };
    for (const listener of listeners) listener();
  };

  const params = new URLSearchParams(win.location?.search ?? "");
  const bridgeUrl = params.get("bridge");
  const ownerKey = params.get("ownerKey");
  if (bridgeUrl) update({ bridge: { url: bridgeUrl, token: params.get("token") ?? "" } });
  if (ownerKey) {
    update({
      context: {
        ownerKey,
        threadId: params.get("threadId"),
        projectId: params.get("projectId"),
        workspaceRoot: params.get("workspaceRoot"),
      },
    });
  }

  const env = (source: ToolCallEnv["source"]): ToolCallEnv => ({
    context: state.context,
    bridge: state.bridge,
    source,
  });

  const api: ConnPanelApi = {
    setContext(context) {
      if (!context || typeof context.ownerKey !== "string") return;
      update({ context });
    },
    setTheme(theme) {
      if (!theme || typeof theme.vars !== "object") return;
      if (options.applyTheme !== false && win.document) {
        applyConnTheme(theme, win.document.documentElement);
      }
      update({ theme });
    },
    setBridge(bridge) {
      if (!bridge || typeof bridge.url !== "string") return;
      update({ bridge });
    },
    // Conn evaluates this with `returnByValue`, so results must be plain JSON and failures
    // must reject with an Error whose message the agent will read.
    async handleToolCall(tool, args) {
      return panel.run(tool, args, env("agent"));
    },
  };
  win.__connPanel = api;

  const pending: ConnPanelPendingCall[] | undefined = win.__connPanelPending;
  if (Array.isArray(pending) && pending.length > 0) {
    win.__connPanelPending = [];
    for (const item of pending) {
      if (item.type === "bridge") api.setBridge(item.payload);
      else if (item.type === "theme") api.setTheme(item.payload);
      else if (item.type === "context") api.setContext(item.payload);
    }
  }

  return {
    api,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    call(tool, input) {
      return panel.run(tool, input, env("ui")) as Promise<ToolResult<T[typeof tool]>>;
    },
  };
}
