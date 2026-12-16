import { useAtomValue } from "@effect/atom-react";
import { EMPTY_HTML_RENDER_DOCUMENT_ATOM } from "@t3tools/client-runtime/state/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  applyHtmlRenderTheme,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  type HtmlRenderReference,
  type HtmlRenderTheme,
} from "@t3tools/shared/htmlRender";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { htmlRenderDocumentAtom, refreshAssetUrl } from "../../state/assets.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { type PostToPage, WebView } from "../../ui/WebView.tsx";
import { useTimelineEmbedWidth } from "./embedWidth.ts";
import { useHtmlRenderTheme } from "./htmlRenderTheme.ts";

const ROW_BOTTOM_MARGIN = 8;
const ACTION_ROW_HEIGHT = 32;
const FULL_SCREEN_GUTTER = 16;

const OVERFLOW_MESSAGE_TYPE = "t3-html-render-overflow";

// apps/mobile's HtmlRenderWebView: an inline frame reports whether its page overflows, and only
// then takes scroll gestures from the timeline.
const OVERFLOW_SCRIPT = `(function(){var last;function report(){var d=document.documentElement,b=document.body;var x=Math.max(d.scrollWidth,b?b.scrollWidth:0)>window.innerWidth+1,y=Math.max(d.scrollHeight,b?b.scrollHeight:0)>window.innerHeight+1,o=x+","+y;if(o===last)return;last=o;window.ReactNativeWebView.postMessage(JSON.stringify({type:${JSON.stringify(OVERFLOW_MESSAGE_TYPE)},x:x,y:y}));}report();if(window.ResizeObserver){var r=new ResizeObserver(report);r.observe(document.documentElement);if(document.body)r.observe(document.body);}window.addEventListener("resize",report);})();true;`;

type Overflow = { readonly x: boolean; readonly y: boolean };

const NO_OVERFLOW: Overflow = { x: false, y: false };

function readOverflowMessage(data: string): Overflow | null {
  let message: unknown;
  try {
    message = JSON.parse(data);
  } catch {
    return null;
  }
  return typeof message === "object" &&
    message !== null &&
    "type" in message &&
    message.type === OVERFLOW_MESSAGE_TYPE &&
    "x" in message &&
    typeof message.x === "boolean" &&
    "y" in message &&
    typeof message.y === "boolean"
    ? { x: message.x, y: message.y }
    : null;
}

function htmlRenderResource(attachmentId: string, title: string) {
  return {
    _tag: "attachment",
    attachmentId,
    fileName: htmlRenderFileName(title),
    mimeType: "text/html",
    disposition: "inline",
  } as const;
}

/**
 * An agent's HTML render: only its own document may load in the top frame, and links it opens go
 * to Safari. Theme changes reach the loaded page as host-context messages.
 */
function HtmlRenderFrame(
  props: (
    | { readonly uri: string; readonly html?: undefined }
    | { readonly html: string; readonly uri?: undefined }
  ) & {
    readonly nested: boolean;
    readonly onLoadError?: () => void;
  },
) {
  const theme = useHtmlRenderTheme();
  const [initialTheme] = useState(theme);
  const [initialHtml] = useState(() =>
    props.html !== undefined ? applyHtmlRenderTheme(props.html, initialTheme) : null,
  );
  const [generation, setGeneration] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [overflow, setOverflow] = useState(NO_OVERFLOW);
  const crashes = useRef(0);
  const post = useRef<PostToPage | null>(null);
  const shownTheme = useRef<HtmlRenderTheme | null>(null);
  const source =
    initialHtml !== null
      ? { html: initialHtml }
      : { url: props.uri + htmlRenderThemeFragment(initialTheme) };
  useEffect(() => {
    if (shownTheme.current === null || shownTheme.current === theme) return;
    shownTheme.current = theme;
    post.current?.(htmlRenderThemeMessage(theme));
  }, [theme]);
  const restart = () => {
    crashes.current += 1;
    if (crashes.current > 1) {
      props.onLoadError?.();
      return;
    }
    shownTheme.current = null;
    setLoaded(false);
    setOverflow(NO_OVERFLOW);
    setGeneration((value) => value + 1);
  };
  return (
    <View
      layout={
        props.nested
          ? { flex: 1 }
          : { flex: 1, paddingLeft: FULL_SCREEN_GUTTER, paddingRight: FULL_SCREEN_GUTTER }
      }
      style={props.nested ? undefined : { background: theme.variables["--background"] }}
    >
      <WebView
        key={generation}
        source={source}
        {...(initialHtml !== null ? { allowedURLs: ["about:blank"] } : {})}
        layout={{ flex: 1 }}
        opensLinksExternally
        nested={props.nested}
        scrollEnabled={!props.nested || overflow.x || overflow.y}
        {...(props.nested ? { injectedScript: OVERFLOW_SCRIPT } : {})}
        onAttach={(send) => {
          post.current = send;
          return () => {
            if (post.current === send) post.current = null;
          };
        }}
        onLoadEnd={() => {
          setLoaded(true);
          shownTheme.current = theme;
          if (theme !== initialTheme) post.current?.(htmlRenderThemeMessage(theme));
        }}
        onLoadError={() => props.onLoadError?.()}
        onTerminate={restart}
        onMessage={(data) => {
          const next = props.nested ? readOverflowMessage(data) : null;
          if (next !== null) setOverflow(next);
        }}
      />
      {loaded ? null : (
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <ActivityIndicator />
        </View>
      )}
    </View>
  );
}

type LockedHtmlRenderDocument =
  | { readonly kind: "html"; readonly html: string }
  | { readonly kind: "uri"; readonly uri: string };

/** apps/mobile's ThreadHtmlRender: the page at its measured height, with a full-screen button. */
export function TimelineHtmlRender(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly render: HtmlRenderReference;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const width = useTimelineEmbedWidth();
  const { attachmentId, title } = props.render;
  const height = htmlRenderFrameHeight(props.render, width);
  const resource = htmlRenderResource(attachmentId, title);
  // Signed URLs and cached HTML stay locked once loaded so renewals or sleep do not reload the view.
  const [locked, setLocked] = useState<LockedHtmlRenderDocument | null>(null);
  const doc = useAtomValue(
    locked === null
      ? htmlRenderDocumentAtom({ environmentId: props.environmentId, attachmentId, title })
      : EMPTY_HTML_RENDER_DOCUMENT_ATOM,
  );
  if (locked === null) {
    if (doc._tag === "Cached") setLocked({ kind: "html", html: doc.html });
    else if (doc._tag === "Remote") setLocked({ kind: "uri", uri: doc.url });
  }
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retried = useRef(false);
  const handleLoadError = () => {
    if (retried.current) {
      setFailed(true);
      return;
    }
    retried.current = true;
    void refreshAssetUrl(props.environmentId, resource).then((next) => {
      if (next === null) setFailed(true);
      else if (locked?.kind !== "uri" || next !== locked.uri) setLocked({ kind: "uri", uri: next });
      else setAttempt((value) => value + 1);
    });
  };
  const showing = locked !== null && !failed;
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, marginBottom: ROW_BOTTOM_MARGIN }}>
      <View
        layout={{
          height: ACTION_ROW_HEIGHT,
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "flex-end",
        }}
      >
        {showing ? (
          <Pressable
            onPress={() =>
              navigation.navigate("HtmlRender", {
                environmentId: props.environmentId,
                threadId: props.threadId,
                attachmentId,
                title,
              })
            }
            layout={{
              width: 28,
              height: 28,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
            }}
            style={{
              background: `${theme.card}cc`,
              borderColor: `${theme.border}99`,
              cornerRadius: 14,
            }}
          >
            <Icon name="arrow.up.left.and.arrow.down.right" size={12} color={theme.iconSubtle} />
          </Pressable>
        ) : null}
      </View>
      <View layout={{ height }}>
        {showing ? (
          locked.kind === "html" ? (
            <HtmlRenderFrame
              key={`cached:${attachmentId}:${attempt}`}
              html={locked.html}
              nested
              onLoadError={handleLoadError}
            />
          ) : (
            <HtmlRenderFrame
              key={`${locked.uri}:${attempt}`}
              uri={locked.uri}
              nested
              onLoadError={handleLoadError}
            />
          )
        ) : failed || (locked === null && doc._tag === "Failure") ? (
          <Pressable
            onPress={() => {
              retried.current = false;
              setFailed(false);
              if (locked === null) {
                void refreshAssetUrl(props.environmentId, resource).then(
                  (next) => next !== null && setLocked({ kind: "uri", uri: next }),
                );
              }
            }}
            layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}
          >
            <Text fontSize={14} color={theme.muted}>
              {m(msg("Page unavailable"))}
            </Text>
          </Pressable>
        ) : (
          <View layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
            <ActivityIndicator />
          </View>
        )}
      </View>
    </View>
  );
}

/** A render full screen, as apps/mobile's attachment screen shows one. */
export function HtmlRenderScreen() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["HtmlRender"];
  const [locked, setLocked] = useState<LockedHtmlRenderDocument | null>(null);
  const doc = useAtomValue(
    locked === null
      ? htmlRenderDocumentAtom({
          environmentId: params.environmentId,
          attachmentId: params.attachmentId,
          title: params.title,
        })
      : EMPTY_HTML_RENDER_DOCUMENT_ATOM,
  );
  if (locked === null) {
    if (doc._tag === "Cached") setLocked({ kind: "html", html: doc.html });
    else if (doc._tag === "Remote") setLocked({ kind: "uri", uri: doc.url });
  }
  const [failed, setFailed] = useState(false);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {locked !== null && !failed ? (
        locked.kind === "html" ? (
          <HtmlRenderFrame html={locked.html} nested={false} onLoadError={() => setFailed(true)} />
        ) : (
          <HtmlRenderFrame uri={locked.uri} nested={false} onLoadError={() => setFailed(true)} />
        )
      ) : failed || (locked === null && doc._tag === "Failure") ? (
        <View layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Text fontSize={14} color={theme.muted}>
            {m(msg("Page unavailable"))}
          </Text>
        </View>
      ) : (
        <View layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator />
        </View>
      )}
    </View>
  );
}
