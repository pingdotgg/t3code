export const PROTOCOL_VERSION = 1 as const;
export const BROWSER_HOST_SCOPE = "browser-host:serve" as const;
export const EXTERNAL_WS_PATH = "/api/preview/external/ws" as const;
export const MAX_WINDOW_SLOTS = 3;

export const SUPPORTED_OPERATIONS = [
  "status",
  "open",
  "navigate",
  "snapshot",
  "click",
  "hover",
  "type",
  "press",
  "scroll",
  "select",
  "evaluate",
  "waitFor",
  "setColorScheme",
  "dialog",
  "handoff",
  "close",
] as const;

export type SupportedOperation = (typeof SUPPORTED_OPERATIONS)[number];

export interface PairedEnvironment {
  readonly environmentId: string;
  readonly label: string;
  readonly routes: ReadonlyArray<string>;
  readonly activeRoute: string;
  readonly requireHttps: boolean;
  readonly loopbackShared: boolean;
  readonly accessToken: string;
  readonly tokenType: "DPoP" | "Bearer";
  readonly expiresAtMs: number;
  readonly enabled: boolean;
  readonly allowedOrigins: ReadonlyArray<string>;
  /** Extension-owned Full Access flag (defaults true / "Auto", narrowed by thread runtimeMode). */
  readonly allowAllOrigins?: boolean;
  /** True when the server revoked the session (4401) or token renewal permanently failed. */
  readonly needsRepair?: boolean;
  readonly source?: "manual" | "connect";
}

export interface ExtensionSettings {
  readonly clientId: string;
  readonly deviceLabel: string;
  readonly browserName: string;
  readonly incognito: boolean;
  readonly paused: boolean;
}

export interface OwnedTabRecord {
  readonly externalTabId: string;
  readonly chromeTabId: number;
  readonly windowId: number;
  readonly environmentId: string;
  readonly threadId: string;
  readonly agentSessionId: string | null;
  readonly url: string | null;
  readonly title: string | null;
  readonly origin: string | null;
  readonly paused: boolean;
  readonly incognito?: boolean;
  readonly visible: boolean;
  readonly allowedOrigins: ReadonlyArray<string>;
  readonly handedOverByUser?: boolean;
  readonly handoffReason?: string | null;
  readonly lastAction?: string;
}

export interface PendingOriginApprovalRecord {
  readonly approvalId: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly externalTabId: string;
  readonly chromeTabId: number;
  readonly origin: string;
  readonly url: string;
  readonly requestedAt: string;
}

export interface EnvironmentConnectionStatus {
  readonly environmentId: string;
  readonly label: string;
  readonly activeRoute: string;
  readonly loopbackShared: boolean;
  readonly enabled: boolean;
  readonly allowAllOrigins?: boolean;
  readonly needsRepair?: boolean;
  readonly state: "connected" | "connecting" | "disconnected" | "error";
  readonly lastError?: string;
  readonly source?: "manual" | "connect";
}

export interface ConnectAccountSnapshot {
  readonly signedIn: boolean;
  readonly relayUrl: string;
  readonly oauthConfigured: boolean;
  readonly syncing: boolean;
  readonly avatarUrl?: string;
  readonly initials?: string;
  readonly deviceFlow?: {
    readonly userCode: string;
    readonly verificationUri: string;
    readonly expiresAtMs: number;
  };
  readonly lastError?: string;
}

export interface SyncedThreadTab {
  readonly url: string;
  readonly title: string | null;
  readonly origin: string | null;
  readonly active: boolean;
  readonly scrollX?: number;
  readonly scrollY?: number;
}

export interface SyncedThreadSummary {
  readonly environmentId: string;
  readonly environmentLabel: string;
  readonly threadId: string;
  readonly sourceClientId: string;
  readonly sourceLabel: string;
  readonly updatedAt: string;
  readonly tabs: ReadonlyArray<SyncedThreadTab>;
}

export interface PopupSnapshot {
  readonly settings: ExtensionSettings;
  readonly environments: ReadonlyArray<EnvironmentConnectionStatus>;
  readonly tabs: ReadonlyArray<OwnedTabRecord>;
  readonly syncedThreads: ReadonlyArray<SyncedThreadSummary>;
  readonly pendingApprovals: ReadonlyArray<PendingOriginApprovalRecord>;
  readonly connect: ConnectAccountSnapshot;
}
