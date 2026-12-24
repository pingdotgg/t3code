import {
  TunnelWebView as NativeTunnelWebView,
  type TunnelLoadError,
  type TunnelNavigation,
} from "app-t3uikit";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type Ref, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { readPreviewTunnelUrl } from "../state/preview.ts";
import { clearTunnelData } from "./uikit.ts";

interface NativeProps extends SharedViewProps {
  environmentId?: string;
  url?: string;
  topInset?: number;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    TunnelWebView: { view: NativeTunnelWebView; props: NativeProps };
  }
}

const NativeTunnelWebViewHost = registerView("TunnelWebView", () => new NativeTunnelWebView(), {
  ...viewPropsSetters,
  environmentId: (view, value) => {
    view.environmentId = value ?? "";
  },
  url: (view, value) => {
    view.url = value ?? "";
  },
  topInset: (view, value) => {
    view.topInset = value ?? 0;
  },
});

export type { TunnelNavigation };

clearWhenEnvironmentRemoved(clearTunnelData);

const TUNNEL_FAILURE_CAUSES = ["environment", "port", "outdated"] as const;
type TunnelFailureCause = (typeof TUNNEL_FAILURE_CAUSES)[number];

export interface TunnelWebViewRef {
  readonly loadUrl: (url: string) => void;
  readonly goBack: () => void;
  readonly goForward: () => void;
  readonly reload: () => void;
}

export interface TunnelLoadFailure {
  /** The address that failed, or empty when WebKit does not report it. */
  readonly url: string;
  /** This device's webview cannot route localhost at all. */
  readonly unsupported: boolean;
  readonly description: string;
  /** What the native proxy saw, shown with the error so a report carries it. */
  readonly debug: string;
  /**
   * Whether the environment itself was out of reach (`environment`), answered that nothing
   * listens on the port (`port`), or runs a T3 Code server without the tunnel (`outdated`).
   */
  readonly cause: TunnelFailureCause | undefined;
}

/**
 * apps/mobile's TunnelWebView (Modules/T3UIKit/src/TunnelWebView.nitro.ts): a native webview whose
 * localhost is the environment's loopback, reached through its preview tunnel. Remount it with a
 * `key` for another environment.
 */
export function TunnelWebView(
  props: Pick<SharedViewProps, "layout"> & {
    readonly ref?: Ref<TunnelWebViewRef>;
    readonly environmentId: EnvironmentId;
    readonly url: string;
    readonly onNavigationChange: (navigation: TunnelNavigation) => void;
    readonly onLoadError: (failure: TunnelLoadFailure) => void;
    /** Whether the last connection could get into the environment's tunnel at all. */
    readonly onAccess?: (available: boolean) => void;
    /** Reported every few dozen points the page scrolls; "up" also at the top. */
    readonly onScrollDirection?: (direction: "up" | "down") => void;
  },
) {
  const { ref, ...callbacks } = props;
  const handlers = useRef(callbacks);
  useLayoutEffect(() => {
    handlers.current = callbacks;
  });
  const native = useRef<NativeTunnelWebView | null>(null);
  useImperativeHandle(ref, () => ({
    loadUrl: (url) => native.current?.loadUrl(url),
    goBack: () => native.current?.goBack(),
    goForward: () => native.current?.goForward(),
    reload: () => native.current?.reload(),
  }));
  // Stable, so React attaches each native view once; handlers read the latest props.
  const [attach] = useState(() => (view: NativeTunnelWebView | null) => {
    if (view === null) return;
    native.current = view;
    let scrollY = 0;
    view.setOnAccessRequest((requestId) => {
      void readPreviewTunnelUrl(handlers.current.environmentId).then((tunnelUrl) => {
        handlers.current.onAccess?.(tunnelUrl !== null);
        view.resolveAccess(requestId, tunnelUrl ?? undefined);
      });
    });
    view.setOnNavigationChange((navigation) => handlers.current.onNavigationChange(navigation));
    view.setOnPageScroll((y) => {
      const down = y > 0 && y > scrollY;
      scrollY = y;
      handlers.current.onScrollDirection?.(down ? "down" : "up");
    });
    view.setOnLoadError((error: TunnelLoadError) =>
      handlers.current.onLoadError({
        url: error.url,
        // The view reports a setup failure with no URL and code -1, before any page loads.
        unsupported: error.code === -1 && error.url === "",
        description: error.description,
        debug: error.debug,
        cause: TUNNEL_FAILURE_CAUSES.find((cause) => cause === error.cause),
      }),
    );
    return () => {
      if (native.current === view) native.current = null;
      view.setOnAccessRequest(undefined);
      view.setOnNavigationChange(undefined);
      view.setOnPageScroll(undefined);
      view.setOnLoadError(undefined);
    };
  });
  return (
    <NativeTunnelWebViewHost
      layout={props.layout}
      environmentId={props.environmentId}
      url={props.url}
      topInset={0}
      ref={attach}
    />
  );
}
