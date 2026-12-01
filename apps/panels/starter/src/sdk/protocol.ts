// The contract Conn's web-panel host speaks: see
// apps/conn-gpui/crates/conn-app/src/panels/web_panel.rs in the Conn repository.

/** Pushed by `setContext` after each page load and whenever the shown thread changes. */
export interface ConnPanelContext {
  readonly ownerKey: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly workspaceRoot?: string | null;
}

/** Pushed by `setTheme`. `vars` keys are CSS custom properties such as `--background`. */
export interface ConnPanelTheme {
  readonly appearance: "dark" | "light";
  readonly vars: Readonly<Record<string, string>>;
}

/** Loopback bridge credentials. Conn sends them only to panels that declare `capabilities`. */
export interface ConnPanelBridgeConfig {
  readonly url: string;
  readonly token: string;
}

/** The `window.__connPanel` object the host calls into. */
export interface ConnPanelApi {
  setContext(context: ConnPanelContext): void;
  setTheme(theme: ConnPanelTheme): void;
  setBridge(bridge: ConnPanelBridgeConfig): void;
  handleToolCall(tool: string, args: unknown): Promise<unknown>;
}

/** Calls the host queued on `window.__connPanelPending` before the module script ran. */
export type ConnPanelPendingCall =
  | { readonly type: "context"; readonly payload: ConnPanelContext }
  | { readonly type: "theme"; readonly payload: ConnPanelTheme }
  | { readonly type: "bridge"; readonly payload: ConnPanelBridgeConfig };

declare global {
  interface Window {
    __connPanel?: ConnPanelApi;
    __connPanelPending?: ConnPanelPendingCall[];
  }
}

/** Every variable Conn's `theme_payload` sends, in its order. */
export const CONN_THEME_TOKENS = [
  "--background",
  "--foreground",
  "--muted",
  "--muted-foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--secondary",
  "--secondary-foreground",
  "--border",
  "--ring",
  "--primary",
  "--primary-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--destructive-foreground",
  "--success",
  "--success-foreground",
  "--warning",
  "--warning-foreground",
  "--info",
  "--info-foreground",
  "--code-background",
  "--shell-field",
  "--shell-control",
  "--shell-divider",
  "--radius",
  "--control-radius",
] as const;

export type ConnThemeToken = (typeof CONN_THEME_TOKENS)[number];

/** Conn waits this long for `window.__connPanel.handleToolCall` to exist on a cold load. */
export const HOST_TOOL_CALL_READY_TIMEOUT_MS = 5000;
