import { WebView as NativeWebView, type WebViewSource } from "app-t3uikit";
import { useLayoutEffect, useRef, useState } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

interface NativeProps extends SharedViewProps {
  source?: WebViewSource;
  allowedURLs?: string[];
  opensLinksExternally?: boolean;
  javaScriptEnabled?: boolean;
  ephemeral?: boolean;
  nested?: boolean;
  scrollEnabled?: boolean;
  injectedScript?: string;
  mediaPlaybackRequiresUserAction?: boolean;
  allowsFullscreenVideo?: boolean;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    WebView: { view: NativeWebView; props: NativeProps };
  }
}

const NativeWebViewHost = registerView("WebView", () => new NativeWebView(), {
  ...viewPropsSetters,
  source: (view, value) => {
    view.source = value;
  },
  allowedURLs: (view, value) => {
    view.allowedURLs = value ?? [];
  },
  opensLinksExternally: (view, value) => {
    view.opensLinksExternally = value ?? false;
  },
  javaScriptEnabled: (view, value) => {
    view.javaScriptEnabled = value ?? true;
  },
  ephemeral: (view, value) => {
    view.ephemeral = value ?? false;
  },
  nested: (view, value) => {
    view.nested = value ?? false;
  },
  scrollEnabled: (view, value) => {
    view.scrollEnabled = value ?? true;
  },
  injectedScript: (view, value) => {
    view.injectedScript = value ?? "";
  },
  mediaPlaybackRequiresUserAction: (view, value) => {
    view.mediaPlaybackRequiresUserAction = value ?? true;
  },
  allowsFullscreenVideo: (view, value) => {
    view.allowsFullscreenVideo = value ?? false;
  },
});

/** Sends a JSON value to the page's top frame as a `message` event. */
export type PostToPage = (message: unknown) => void;

/** Runs app-written script in the top frame within the call, keeping a tap's activation. */
export type RunScript = (source: string) => void;

export interface WebViewProps extends Pick<SharedViewProps, "layout" | "style"> {
  readonly source: WebViewSource;
  /** Top-frame documents the view may show; `source.url` is always allowed. */
  readonly allowedURLs?: ReadonlyArray<string>;
  /** Links the user taps away from allowed pages, and new windows, open in Safari. */
  readonly opensLinksExternally?: boolean;
  /** Takes tapped links instead of Safari, with `opensLinksExternally`. Set it from the first render. */
  readonly onOpenLink?: (url: string) => void;
  readonly javaScriptEnabled?: boolean;
  readonly ephemeral?: boolean;
  /** Inside a scrolling list: no bounce, scroll indicators or safe-area inset. */
  readonly nested?: boolean;
  readonly scrollEnabled?: boolean;
  /** Runs in the top frame once each document loads. Read on the first load only. */
  readonly injectedScript?: string;
  /** False lets media play without a tap. Read on the first load only. */
  readonly mediaPlaybackRequiresUserAction?: boolean;
  /** Lets a page's video go full screen on Android. */
  readonly allowsFullscreenVideo?: boolean;
  readonly onMessage?: (data: string) => void;
  readonly onLoadEnd?: (url: string) => void;
  readonly onLoadError?: (status: number, description: string) => void;
  readonly onTerminate?: () => void;
  /** Called once the native view exists; the returned cleanup runs when it goes away. */
  readonly onAttach?: (post: PostToPage, run: RunScript) => (() => void) | void;
}

/**
 * A WKWebView (see Modules/T3UIKit/src/WebView.nitro.ts). Remount it with a `key` to load a new
 * source with a fresh configuration, or after `onTerminate`.
 */
export function WebView(props: WebViewProps) {
  const handlers = useRef(props);
  useLayoutEffect(() => {
    handlers.current = props;
  });
  // Stable, so React attaches each native view once; handlers read the latest props.
  const [attach] = useState(() => (view: NativeWebView | null) => {
    if (view === null) return;
    if (handlers.current.onOpenLink) {
      view.setOnOpenLink((url) => handlers.current.onOpenLink?.(url));
    }
    view.setOnMessage((data) => handlers.current.onMessage?.(data));
    view.setOnLoadEnd((url) => handlers.current.onLoadEnd?.(url));
    view.setOnLoadError((status, description) =>
      handlers.current.onLoadError?.(status, description),
    );
    view.setOnTerminate(() => handlers.current.onTerminate?.());
    const detach = handlers.current.onAttach?.(
      (message) => view.postToPage(JSON.stringify(message)),
      (source) => view.runScript(source),
    );
    return () => {
      detach?.();
      view.setOnOpenLink(undefined);
      view.setOnMessage(undefined);
      view.setOnLoadEnd(undefined);
      view.setOnLoadError(undefined);
      view.setOnTerminate(undefined);
    };
  });
  const allowed = [...(props.allowedURLs ?? [])];
  if (props.source.url !== undefined) allowed.push(props.source.url);
  return (
    <NativeWebViewHost
      layout={props.layout}
      style={props.style}
      source={props.source}
      allowedURLs={allowed}
      opensLinksExternally={props.opensLinksExternally ?? false}
      javaScriptEnabled={props.javaScriptEnabled ?? true}
      ephemeral={props.ephemeral ?? false}
      nested={props.nested ?? false}
      scrollEnabled={props.scrollEnabled ?? true}
      injectedScript={props.injectedScript ?? ""}
      mediaPlaybackRequiresUserAction={props.mediaPlaybackRequiresUserAction ?? true}
      allowsFullscreenVideo={props.allowsFullscreenVideo ?? false}
      ref={attach}
    />
  );
}
