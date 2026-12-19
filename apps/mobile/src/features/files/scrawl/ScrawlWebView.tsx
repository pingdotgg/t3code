import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { View } from "react-native";
import { WebView, type WebViewProps } from "react-native-webview";
import { uuidv4 } from "../../../lib/uuid";
import { useStableCallback } from "../../../lib/useStableCallback";
import { DictationMarkupOverlay } from "./DictationMarkupOverlay";
import { captureScrawlScreen, DocumentFrame, type ScrawlCanvasProps } from "./ScrawlCanvas";

const ignore = () => {};
const withoutFragment = (url: string) => url.split("#", 1)[0];

function trackClosedShadows(token: string) {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- WebView bootstrap script
  return `(() => {
    if (typeof window["${token}"] === "function") return;
    const original = Element.prototype.attachShadow;
    if (typeof original !== "function") return;
    let closed = [];
    Object.defineProperty(window, "${token}", {
      configurable: false,
      enumerable: false,
      writable: false,
      value: () => closed.filter((entry) => entry.host.isConnected).map((entry) => entry.root),
    });
    Element.prototype.attachShadow = function (init) {
      const root = original.call(this, init);
      if (init && init.mode === "closed") closed.push({ host: this, root });
      return root;
    };
  })(); true;`;
}

function maskFields(id: string, closedShadowToken: string) {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- WebView script and stylesheet
  return `(() => {
    const root = document.documentElement;
    const fields = 'input:not([type=button],[type=submit],[type=reset],[type=image],[type=checkbox],[type=radio],[type=range],[type=color]), textarea, [contenteditable]:not([contenteditable=false])';
    const masks = new Map();
    const inert = root.inert;
    window["${id}"] = () => {
      for (const mask of masks.values()) mask.remove();
      root.inert = inert;
      delete window["${id}"];
    };
    function* scopes(scope, seen = new Set()) {
      if (seen.has(scope)) return;
      seen.add(scope);
      yield scope;
      if (scope.nodeType === 9) {
        const readClosed = scope.defaultView?.["${closedShadowToken}"];
        if (typeof readClosed !== "function") {
          yield null;
          return;
        }
        for (const closedRoot of readClosed()) yield* scopes(closedRoot, seen);
      }
      for (const element of scope.querySelectorAll("*")) {
        if (element.shadowRoot) yield* scopes(element.shadowRoot, seen);
        if (element.localName === "iframe") {
          const child = element.contentDocument;
          if (!child?.documentElement) yield null;
          else yield* scopes(child, seen);
        }
      }
    }
    const fail = () => window.ReactNativeWebView.postMessage("${id}:failed");
    document.activeElement?.blur?.();
    root.inert = true;
    for (const scope of scopes(document)) {
      if (!scope) return fail();
      const owner = scope.ownerDocument ?? scope;
      const mask = owner.createElement("style");
      mask.textContent = fields + " { opacity: 0 !important; transition: none !important; }";
      masks.set(scope, mask);
      (scope === owner ? owner.head ?? owner.documentElement : scope).append(mask);
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!root.inert || !root.isConnected) return fail();
      for (const scope of scopes(document)) {
        const mask = masks.get(scope);
        if (!mask?.isConnected || !mask.sheet) return fail();
        for (const field of scope.querySelectorAll(fields)) {
          const style = field.ownerDocument.defaultView?.getComputedStyle(field);
          if (style?.opacity !== "0" || style.display === "contents") return fail();
        }
      }
      window.ReactNativeWebView.postMessage("${id}");
    }));
  })(); true;`;
}

function restoreFields(id: string) {
  return `window["${id}"]?.(); true;`;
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
  const [closedShadowToken] = useState(() => `t3-scrawl-closed-${uuidv4()}`);
  const [document, setDocument] = useState<"loading" | "ready" | "unavailable">("loading");
  const original = (url: string) => withoutFragment(url) === withoutFragment(props.source.uri);
  const loaded = document === "ready" && !suspended;
  const [size, setSize] = useState({ width: 0, height: 0 });
  const measured = useRef(size);
  const ready = loaded && size.width > 0 && size.height > 0;
  const active = scrawl?.active === true && ready;
  const maskSize = active && scrawl.masking ? size : null;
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
    if (!maskSize || !view) return null;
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
    view.injectJavaScript(maskFields(id, closedShadowToken));
    return cycle;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restore interactive fields as soon as the drawing surface leaves the WebView
  useLayoutEffect(() => {
    if (!maskSize) return;
    ensureMask();
    return () => {
      mask.current?.restore();
      mask.current = null;
    };
  }, [maskSize, ensureMask]);

  const capture = useStableCallback(async () => {
    const target = frameRef?.current;
    const cycle = ensureMask();
    if (!target || !cycle || !(await cycle.ready.promise))
      throw new Error("Scrawl page unavailable");
    return captureScrawlScreen(
      target,
      size,
      () => mask.current !== cycle || frameRef.current !== target || measured.current !== size,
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
        pointerEvents={maskSize ? "none" : "auto"}
        onLayout={({
          nativeEvent: {
            layout: { width, height },
          },
        }) => {
          if (measured.current.width === width && measured.current.height === height) return;
          measured.current = { width, height };
          setSize(measured.current);
        }}
      >
        <WebView<object>
          {...props}
          ref={viewRef}
          contentInsetAdjustmentBehavior="never"
          injectedJavaScriptBeforeContentLoaded={
            props.injectedJavaScriptBeforeContentLoaded
              ? `${trackClosedShadows(closedShadowToken)}\n${props.injectedJavaScriptBeforeContentLoaded}`
              : trackClosedShadows(closedShadowToken)
          }
          injectedJavaScriptBeforeContentLoadedForMainFrameOnly={false}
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
            else if (pending && event.nativeEvent.data === `${pending.id}:failed`)
              pending.ready.resolve(false);
            else if (!maskSize) props.onMessage?.(event);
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
      {maskSize && scrawl.drawing ? (
        <DictationMarkupOverlay
          key={`${maskSize.width}:${maskSize.height}`}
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
