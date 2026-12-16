import type { BrowserApi, WebRequestDetails } from "../shared/browserApi.ts";
import type { BridgeNetworkEntry } from "../shared/protocol.ts";
import { withoutDataPayload } from "../shared/values.ts";

const MAX_ENTRIES = 200;
const MAX_URL_LENGTH = 2048;
// Firefox MV3 rejects a webRequest listener without a filter; every URL is filtered in `record`.
const REQUEST_FILTER = { urls: ["<all_urls>"] } as const;

export interface DiagnosticsTarget {
  readonly threadId: string;
  readonly tabId: string;
}

export interface DiagnosticsRecorderOptions {
  readonly api: BrowserApi;
  readonly lookup: (browserTabId: number, requestUrl: string) => DiagnosticsTarget | undefined;
  readonly emit: (target: DiagnosticsTarget, entry: BridgeNetworkEntry) => void;
  readonly now?: () => number;
}

const isHttpUrl = (url: string): boolean => /^https?:\/\//i.test(url);

const entryFrom = (
  details: WebRequestDetails,
  status: number | null,
  failed: boolean,
  timestamp: string,
): BridgeNetworkEntry => ({
  url: withoutDataPayload(details.url).slice(0, MAX_URL_LENGTH),
  method: details.method || "GET",
  status,
  failed,
  ...(details.error === undefined ? {} : { errorText: details.error }),
  timestamp,
});

/**
 * A bounded network log for agent tabs. It keeps only request metadata; headers, cookies,
 * authorization values, and response bodies are never read or stored.
 */
export class DiagnosticsRecorder {
  private readonly options: DiagnosticsRecorderOptions;
  private readonly entriesByTab = new Map<number, BridgeNetworkEntry[]>();
  private uninstall: (() => void) | null = null;

  constructor(options: DiagnosticsRecorderOptions) {
    this.options = options;
  }

  install(): () => void {
    if (this.uninstall !== null) return this.uninstall;
    const onCompleted = (details: WebRequestDetails) => {
      const status = details.statusCode ?? null;
      this.record(details, status, status !== null && status >= 400);
    };
    const onError = (details: WebRequestDetails) => {
      this.record(details, null, true);
    };
    this.options.api.webRequest.onCompleted.addListener(onCompleted, REQUEST_FILTER);
    this.options.api.webRequest.onErrorOccurred.addListener(onError, REQUEST_FILTER);
    this.uninstall = () => {
      this.options.api.webRequest.onCompleted.removeListener?.(onCompleted, REQUEST_FILTER);
      this.options.api.webRequest.onErrorOccurred.removeListener?.(onError, REQUEST_FILTER);
      this.uninstall = null;
    };
    return this.uninstall;
  }

  entriesFor(browserTabId: number): BridgeNetworkEntry[] {
    return [...(this.entriesByTab.get(browserTabId) ?? [])];
  }

  forget(browserTabId: number): void {
    this.entriesByTab.delete(browserTabId);
  }

  private record(details: WebRequestDetails, status: number | null, failed: boolean): void {
    const target = this.options.lookup(details.tabId, details.url);
    if (target === undefined || !isHttpUrl(details.url)) return;
    const timestamp = new Date(
      details.timeStamp ?? this.options.now?.() ?? Date.now(),
    ).toISOString();
    const entry = entryFrom(details, status, failed, timestamp);
    const entries = this.entriesByTab.get(details.tabId) ?? [];
    entries.push(entry);
    if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
    this.entriesByTab.set(details.tabId, entries);
    // The server reads diagnostics from tab events; successful requests would only add noise.
    if (failed) this.options.emit(target, entry);
  }
}
