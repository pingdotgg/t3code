export const API_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
] as const;

export type ApiMethod = (typeof API_METHODS)[number];

export interface ApiHeader {
  readonly name: string;
  readonly value: string;
}

export interface ApiRequestPayload {
  readonly method: string;
  readonly url: string;
  readonly headers: readonly ApiHeader[];
  readonly body: string | null;
  readonly timeoutMs?: number;
}

export interface ApiResponsePayload {
  readonly error: string | null;
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly headers: readonly ApiHeader[];
  readonly body: string;
  readonly bodyEncoding: "text" | "base64";
  readonly size: number;
  readonly truncated: boolean;
  readonly durationMs: number;
}

export interface KeyValueRow {
  readonly id: string;
  readonly name: string;
  readonly value: string;
  readonly enabled: boolean;
}

export type AuthType = "none" | "bearer" | "basic" | "apikey";

export interface AuthConfig {
  readonly type: AuthType;
  readonly token: string;
  readonly username: string;
  readonly password: string;
  readonly apiKeyName: string;
  readonly apiKeyValue: string;
  readonly apiKeyIn: "header" | "query";
}

export type BodyMode = "none" | "json" | "raw" | "form";

export interface ApiRequestDraft {
  readonly id: string;
  readonly method: string;
  readonly url: string;
  readonly params: readonly KeyValueRow[];
  readonly headers: readonly KeyValueRow[];
  readonly bodyMode: BodyMode;
  readonly body: string;
  readonly auth: AuthConfig;
}

export interface ApiResult {
  readonly response: ApiResponsePayload | null;
  readonly sending: boolean;
  readonly via: "bridge" | "fetch" | null;
}

export interface ConnPanelContext {
  readonly ownerKey: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly workspaceRoot?: string | null;
}

export interface ConnPanelTheme {
  readonly appearance: "dark" | "light";
  readonly vars: Readonly<Record<string, string>>;
}

export interface ConnPanelBridgeConfig {
  readonly url: string;
  readonly token: string;
}

export interface ConnPanelApi {
  setContext: (context: ConnPanelContext) => void;
  setTheme: (theme: ConnPanelTheme) => void;
  setBridge: (bridge: ConnPanelBridgeConfig) => void;
}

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
