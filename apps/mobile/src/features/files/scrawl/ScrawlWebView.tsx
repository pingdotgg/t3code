import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { View } from "react-native";
import { WebView, type WebViewProps } from "react-native-webview";
import { uuidv4 } from "../../../lib/uuid";
import { useStableCallback } from "../../../lib/useStableCallback";
import { DictationMarkupOverlay } from "./DictationMarkupOverlay";
import { captureScrawlScreen, DocumentFrame, type ScrawlCanvasProps } from "./ScrawlCanvas";

const ignore = () => {};
const withoutFragment = (url: string) => url.split("#", 1)[0];

function maskFields(id: string) {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- WebView script and stylesheet
  return `(() => {
    const root = document.documentElement;
    const mask = document.createElement("style");
    mask.id = "${id}";
    mask.textContent = 'input:not([type=button],[type=submit],[type=reset],[type=image],[type=checkbox],[type=radio],[type=range],[type=color]), textarea, [contenteditable]:not([contenteditable=false]) { opacity: 0 !important; transition: none !important; }';
    mask.dataset.inert = String(root.inert);
    document.head.append(mask);
    document.activeElement?.blur?.();
    root.inert = true;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (mask.isConnected && mask.sheet && root.inert) window.ReactNativeWebView.postMessage(mask.id);
    }));
  })(); true;`;
}

function restoreFields(id: string) {
  return `(() => {
    const mask = document.getElementById("${id}");
    if (!mask) return;
    document.documentElement.inert = mask.dataset.inert === "true";
    mask.remove();
  })(); true;`;
}

export function ScrawlWebView({
  scrawl,
  ref,
  backgroundColor,
  suspended,
  ...props
}: WebViewProps & {
  readonly ref?: RefObject<WebView<object> | null>;
  readonly source: { readonly uri: string };
  readonly scrawl?: ScrawlCanvasProps;
  readonly backgroundColor?: string;
  readonly suspended?: boolean;
}) {
  const localRef = useRef<WebView<object>>(null);
  const viewRef = ref ?? localRef;
  const frameRef = scrawl?.frameRef;
  const [document, setDocument] = useState<"loading" | "ready" | "unavailable">("loading");
  const original = (url: string) => withoutFragment(url) === withoutFragment(props.source.uri);
  const loaded = document === "ready" && !suspended;
  const [size, setSize] = useState({ width: 0, height: 0 });
  const ready = loaded && size.width > 0 && size.height > 0;
  const active = scrawl?.active === true && ready;
  const masking = active && scrawl.masking;
  const reportReady = useStableCallback((value: boolean) => scrawl?.onReady(value));
  const mask = useRef<{
    id: string;
    ready: PromiseWithResolvers<boolean>;
    restore: () => void;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dictation requires a loaded and measured native document
  useLayoutEffect(() => {
    if (!ready) return;
    reportReady(true);
    return () => reportReady(false);
  }, [ready, reportReady]);

  // The overlay can request its snapshot in a child layout effect before ours runs.
  const ensureMask = useStableCallback(() => {
    if (mask.current) return mask.current;
    const view = viewRef.current;
    if (!masking || !view) return null;
    const id = `t3-scrawl-${uuidv4()}`;
    const ready = Promise.withResolvers<boolean>();
    const timeout = setTimeout(() => ready.resolve(false), 3000);
    const cycle = {
      id,
      ready,
      restore: () => {
        clearTimeout(timeout);
        ready.resolve(false);
        view.injectJavaScript(restoreFields(id));
      },
    };
    mask.current = cycle;
    view.injectJavaScript(maskFields(id));
    return cycle;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restore interactive fields as soon as the drawing surface leaves the WebView
  useLayoutEffect(() => {
    if (!masking) return;
    ensureMask();
    return () => {
      mask.current?.restore();
      mask.current = null;
    };
  }, [masking, ensureMask]);

  const capture = useStableCallback(async () => {
    const target = frameRef?.current;
    const cycle = ensureMask();
    if (!target || !cycle || !(await cycle.ready.promise))
      throw new Error("Scrawl page unavailable");
    return captureScrawlScreen(
      target,
      size,
      () => mask.current !== cycle || frameRef.current !== target,
    );
  });

  if (!scrawl) return <WebView<object> {...props} ref={ref} />;
  return (
    <DocumentFrame>
      <View
        className="flex-1 overflow-hidden bg-card"
        style={backgroundColor ? { backgroundColor } : undefined}
        collapsable={false}
        ref={frameRef}
        pointerEvents={masking ? "none" : "auto"}
        onLayout={({
          nativeEvent: {
            layout: { width, height },
          },
        }) => {
          setSize((current) =>
            current.width === width && current.height === height ? current : { width, height },
          );
        }}
      >
        <WebView<object>
          {...props}
          ref={viewRef}
          contentInsetAdjustmentBehavior="never"
          {...(active && {
            // WebView opens non-whitelisted schemes in the OS before consulting the callback.
            originWhitelist: ["*"],
            allowsLinkPreview: false,
            allowsBackForwardNavigationGestures: false,
            onOpenWindow: ignore,
          })}
          onMessage={(event) => {
            const pending = mask.current;
            if (pending && event.nativeEvent.data === pending.id) pending.ready.resolve(true);
            else if (!masking) props.onMessage?.(event);
          }}
          onShouldStartLoadWithRequest={(request) => {
            if (active && request.isTopFrame !== false && !original(request.url)) return false;
            const allowed = props.onShouldStartLoadWithRequest?.(request) ?? true;
            if (allowed && request.isTopFrame !== false && !original(request.url))
              setDocument("unavailable");
            return allowed;
          }}
          onNavigationStateChange={(state) => {
            if (!original(state.url)) setDocument("unavailable");
            props.onNavigationStateChange?.(state);
          }}
          onLoadStart={(event) => {
            setDocument(original(event.nativeEvent.url) ? "loading" : "unavailable");
            props.onLoadStart?.(event);
          }}
          onLoad={(event) => {
            const matches = original(event.nativeEvent.url);
            setDocument((state) => (matches && state !== "unavailable" ? "ready" : "unavailable"));
            props.onLoad?.(event);
          }}
          onError={(event) => {
            setDocument("unavailable");
            props.onError?.(event);
          }}
          onHttpError={(event) => {
            if (original(event.nativeEvent.url)) {
              setDocument("unavailable");
              props.onHttpError?.(event);
            }
          }}
          onContentProcessDidTerminate={(event) => {
            setDocument("unavailable");
            props.onContentProcessDidTerminate?.(event);
          }}
          onRenderProcessGone={(event) => {
            setDocument("unavailable");
            props.onRenderProcessGone?.(event);
          }}
        />
      </View>
      {masking ? (
        <DictationMarkupOverlay
          key={`${size.width}:${size.height}`}
          tool="pen"
          store={scrawl.store}
          canvasBottom={scrawl.canvasBottom}
          capture={capture}
          onCaptureError={scrawl.onCaptureError}
          onClose={() => scrawl.store.closeOverlay()}
        />
      ) : null}
    </DocumentFrame>
  );
}
