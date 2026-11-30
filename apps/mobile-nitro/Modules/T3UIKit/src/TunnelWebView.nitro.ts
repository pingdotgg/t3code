import { Android, iOS } from "nitro-core";
import type { View } from "react-nitro-renderer/hybrids";

export * from "#nitro/TunnelWebView";

/** Where the page is, as the bar shows it. */
export interface TunnelNavigation {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** The page's theme-color, else its background, as #rrggbb; empty when unknown. */
  pageColor: string;
}

/** A failed load. `code` -1 with an empty `url` means the view could not set up the tunnel. */
export interface TunnelLoadError {
  code: number;
  description: string;
  /** The address that failed, or empty when WebKit did not report it. */
  url: string;
  /** What the proxy saw, shown with the error so a report carries it. */
  debug: string;
  /** "environment", "port", "outdated", or empty. */
  cause: string;
}

/**
 * apps/mobile's T3PreviewTunnel view: `localhost` is the environment's loopback, via its tunnel.
 * Each connection asks JS for a ticketed tunnel URL through `onAccessRequest`; answer with
 * `resolveAccess`. `environmentId` is read once: remount for another environment.
 */
@iOS({ language: "swift", implementation: { className: "HybridTunnelWebView" } })
@Android({ language: "kotlin", implementation: { className: "HybridTunnelWebView" } })
export declare class TunnelWebView extends View {
  public constructor();
  environmentId: string;
  /** Loads when it changes and differs from the page showing. */
  url: string;
  /** Room at the top the page scrolls under, for a bar laid over it. */
  topInset: number;
  /** Opens `url`, even when it is the address already showing. */
  loadUrl(url: string): void;
  goBack(): void;
  goForward(): void;
  /** Retries what failed, or reloads the page. */
  reload(): void;
  /** Answers an access request with the tunnel URL, or undefined when it is out of reach. */
  resolveAccess(requestId: string, url: string | undefined): void;
  setOnAccessRequest(listener: ((requestId: string) => void) | undefined): void;
  setOnNavigationChange(listener: ((navigation: TunnelNavigation) => void) | undefined): void;
  setOnLoadError(listener: ((error: TunnelLoadError) => void) | undefined): void;
  /** How far the user has scrolled down since the top, every few dozen points. */
  setOnPageScroll(listener: ((y: number) => void) | undefined): void;
}
