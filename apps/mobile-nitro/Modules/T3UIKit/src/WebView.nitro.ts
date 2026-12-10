import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/WebView";

/** A page to load, or markup with `baseURL` as its origin (none: an opaque about:blank document). */
export interface WebViewSource {
  url?: string;
  html?: string;
  baseURL?: string;
}

/**
 * A WKWebView whose top frame shows only `allowedURLs` (no fragment or trailing slash); other tapped
 * links and new windows go to Safari with `opensLinksExternally`, else nowhere. The top frame talks
 * back via `window.ReactNativeWebView.postMessage`. `javaScriptEnabled`, `ephemeral`,
 * `injectedScript` and `mediaPlaybackRequiresUserAction` are read on the first load.
 */
@iOS({ language: "swift", implementation: { className: "HybridWebView" } })
@Android({ language: "kotlin", implementation: { className: "HybridWebView" } })
export declare class WebView extends View {
  public constructor();
  source?: WebViewSource;
  allowedURLs: string[];
  opensLinksExternally: boolean;
  /**
   * With `opensLinksExternally`, a tapped link or new window whose URL starts with one of these
   * goes to the `setOnOpenLink` listener in place of the system.
   */
  hostLinkPrefixes: string[];
  javaScriptEnabled: boolean;
  /** No cookies, storage or cache outlive the view. */
  ephemeral: boolean;
  /** Inside a scrolling list: no bounce, scroll indicators or safe-area content inset. */
  nested: boolean;
  scrollEnabled: boolean;
  /** Runs in the top frame once each document has loaded. */
  injectedScript: string;
  /** False lets media play without a tap, as the preview stream's picture in picture needs. */
  mediaPlaybackRequiresUserAction: boolean;
  /** Posts a JSON value to the top frame's window as a `message` event from itself. */
  postToPage(json: string): void;
  /**
   * Runs `source` in the top frame, synchronously within the call, so the page may use APIs that
   * need the tap that triggered it. Only for documents the app wrote; never pass page input.
   */
  runScript(source: string): void;
  setOnMessage(listener: ((data: string) => void) | undefined): void;
  /** A tapped link or new window matching `hostLinkPrefixes`; nothing opens by itself. */
  setOnOpenLink(listener: ((url: string) => void) | undefined): void;
  /** The top frame finished loading `url`. */
  setOnLoadEnd(listener: ((url: string) => void) | undefined): void;
  /** `status` is the HTTP status of a failed top-frame response, or 0 for a network failure. */
  setOnLoadError(listener: ((status: number, description: string) => void) | undefined): void;
  /** The web content process died; remount the view to recover. */
  setOnTerminate(listener: (() => void) | undefined): void;
}
