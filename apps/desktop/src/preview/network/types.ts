/**
 * Contract types for the future E10 CDP hook. This file is deliberately
 * type-only: it does not attach a debugger or mutate Preview Manager state.
 *
 * The owning tab session is the unit of persistence: keep one registry keyed by
 * tab id outside the page lifecycle, so navigating or refreshing a webview
 * clears only the request log, never the response overrides.
 */

export interface CdpRequestWillBeSent {
  readonly kind: "requestWillBeSent";
  readonly requestId: string;
  readonly url: string;
  readonly method: string;
  readonly timestampMs: number;
  readonly resourceType: string | undefined;
}

export interface CdpResponseReceived {
  readonly kind: "responseReceived";
  readonly requestId: string;
  readonly status: number;
  readonly timestampMs: number;
  readonly resourceType: string | undefined;
}

export interface CdpLoadingFinished {
  readonly kind: "loadingFinished";
  readonly requestId: string;
  readonly timestampMs: number;
}

export interface CdpLoadingFailed {
  readonly kind: "loadingFailed";
  readonly requestId: string;
  readonly errorText: string;
  readonly timestampMs: number;
}

export interface CdpRequestPaused {
  readonly kind: "requestPaused";
  readonly requestId: string;
  readonly url: string;
  readonly method: string;
}

export type CdpNetworkEvent =
  | CdpRequestWillBeSent
  | CdpResponseReceived
  | CdpLoadingFinished
  | CdpLoadingFailed
  | CdpRequestPaused;

export interface NetworkOverrideView {
  readonly urlPattern: string;
  readonly body: string;
  readonly status: number;
  readonly contentType: string;
}

export interface CdpNetworkHookHost {
  /** Called from the manager's single `BrowserControlSession.onMessage`. */
  readonly recordEvent: (tabId: string, event: CdpNetworkEvent) => void;
  /** Returns the winning override for a paused request, if enabled. */
  readonly matchingOverride: (tabId: string, url: string) => NetworkOverrideView | undefined;
}

export interface CdpCommandSender {
  /** The manager's shared `Electron.Debugger`; never a second attachment. */
  readonly sendCommand: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}

export type CdpNetworkDomainMethod =
  | "Network.enable"
  | "Network.disable"
  | "Fetch.enable"
  | "Fetch.disable"
  | "Fetch.fulfillRequest"
  | "Fetch.continueRequest";

/** Shape sent over the desktop preview bridge to the web panel. */
export interface NetworkInspectorTabSnapshot {
  readonly tabId: string;
  readonly requests: ReadonlyArray<{
    readonly id: string;
    readonly url: string;
    readonly method: string;
    readonly status: number | null;
    readonly startTimeMs: number;
    readonly durationMs: number | null;
    readonly error: string | undefined;
  }>;
  readonly overrides: ReadonlyArray<
    NetworkOverrideView & { readonly id: string; readonly enabled: boolean }
  >;
}
