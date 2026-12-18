/**
 * Mirror of the browser-bridge wire contract in packages/contracts/src/browserBridge.ts.
 * Kept local so the extension bundle does not pull in the Effect runtime.
 */

export const SUPPORTED_OPERATIONS = [
  "status",
  "open",
  "navigate",
  "snapshot",
  "click",
  "type",
  "press",
  "scroll",
  "hover",
  "select",
  "evaluate",
  "waitFor",
  "run",
  "handoff",
  "close",
] as const;

export type SupportedOperation = (typeof SUPPORTED_OPERATIONS)[number];

export interface BridgeContainer {
  readonly id: string;
  readonly name: string;
  readonly color?: string;
  readonly icon?: string;
}

export interface BridgeHello {
  readonly type: "bridge.hello";
  readonly bridgeId: string;
  readonly browserName: string;
  readonly browserVersion?: string;
  readonly platform?: string;
  readonly supportedOperations: readonly SupportedOperation[];
  readonly containers: readonly BridgeContainer[];
}

export type TabEvent =
  | "navigated"
  | "loading"
  | "loadFailed"
  | "humanInput"
  | "closed"
  | "consoleError";

export interface BridgeErrorMessage {
  readonly _tag: string;
  readonly message: string;
  readonly detail?: unknown;
}

export interface BridgeResponse {
  readonly type: "bridge.response";
  readonly requestId: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: BridgeErrorMessage;
}

export interface BridgeConsoleEntry {
  readonly level: string;
  readonly text: string;
  readonly timestamp: string;
  readonly source?: string;
}

export interface BridgeTabEvent {
  readonly type: "bridge.tabEvent";
  readonly threadId: string;
  readonly tabId: string;
  readonly event: TabEvent;
  readonly url?: string;
  readonly title?: string;
  readonly code?: number;
  readonly description?: string;
  readonly consoleEntry?: BridgeConsoleEntry;
  readonly networkEntry?: BridgeNetworkEntry;
}

export interface BridgeNetworkEntry {
  readonly url: string;
  readonly method: string;
  readonly status: number | null;
  readonly failed: boolean;
  readonly errorText?: string;
  readonly timestamp: string;
}

export interface BridgeFrame {
  readonly type: "bridge.frame";
  readonly threadId: string;
  readonly tabId: string;
  readonly mimeType: "image/jpeg";
  readonly data: string;
  readonly width: number;
  readonly height: number;
}

export type ClientMessage =
  | BridgeHello
  | { readonly type: "bridge.containersChanged"; readonly containers: readonly BridgeContainer[] }
  | BridgeResponse
  | BridgeTabEvent
  | BridgeFrame
  | { readonly type: "bridge.pong" };

export interface BridgeRequest {
  readonly type: "bridge.request";
  readonly requestId: string;
  readonly threadId: string;
  readonly tabId?: string;
  readonly operation: string;
  readonly input: unknown;
  readonly timeoutMs: number;
}

export interface ViewerStateMessage {
  readonly type: "bridge.viewerState";
  readonly threadId: string;
  readonly tabId: string;
  readonly activeViewers: number;
  readonly paused: boolean;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly quality: number;
}

export type ServerMessage =
  | {
      readonly type: "bridge.welcome";
      readonly backendId: string;
      readonly environmentId: string;
    }
  | BridgeRequest
  | ViewerStateMessage
  | { readonly type: "bridge.turn"; readonly threadId: string; readonly active: boolean }
  | { readonly type: "bridge.ping" };
