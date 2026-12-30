import {
  type AndroidWebViewLoadWatchdog,
  createAndroidWebViewLoadWatchdog,
  refreshAssetUrlWithTimeout,
} from "@t3tools/client-runtime/file-preview";
import {
  HTML_RENDER_CITE_HEIGHT,
  htmlRenderCitation,
  htmlRenderCiteTop,
} from "@t3tools/client-runtime/html-render-citation";
import { insertComposerCitation, useComposerQuoteLocked } from "./Composer.tsx";
import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts/assistantCitations";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  HTML_RENDER_NATIVE_SELECTION_SCRIPT,
  readHtmlRenderSelection,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  type HtmlRenderReference,
  type HtmlRenderTheme,
} from "@t3tools/shared/htmlRender";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, useRootContext, View, type ViewRef } from "nitro-ui-renderer";

import { currentFormattingLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { refreshAssetUrl, useAssetUrlState, useNewSession } from "../../state/assets.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useUnadjustedBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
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

function parseMessage(data: string): unknown {
  let message: unknown;
  try {
    message = JSON.parse(data);
  } catch {
    return null;
  }
  return message;
}

function readOverflowMessage(message: unknown): Overflow | null {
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
function HtmlRenderFrame(props: {
  readonly uri: string;
  readonly onCite?: ((text: string) => boolean) | undefined;
  readonly nested: boolean;
  readonly onLoad: () => void;
  readonly onLoadError?: () => void;
}) {
  const m = useMessages();
  const colors = useTheme();
  const [selected, setSelected] = useState("");
  const { top } = useSafeArea("top");
  const bottomInset = useUnadjustedBottomInset();
  const [citeTop, setCiteTop] = useState(8);
  const container = useRef<ViewRef>(null);
  const root = useRootContext();
  const theme = useHtmlRenderTheme();
  const [initialTheme] = useState(theme);
  const [generation, setGeneration] = useState(0);
  const [committed, setCommitted] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [overflow, setOverflow] = useState(NO_OVERFLOW);
  const crashes = useRef(0);
  const erroredGeneration = useRef(-1);
  const post = useRef<PostToPage | null>(null);
  const shownTheme = useRef<HtmlRenderTheme | null>(null);
  const loadWatchdog = useRef<AndroidWebViewLoadWatchdog | null>(null);
  const reportLoadError = () => {
    if (erroredGeneration.current === generation) return;
    erroredGeneration.current = generation;
    loadWatchdog.current?.stop();
    props.onLoadError?.();
  };
  const onLoadTimeout = useEffectEvent(() => reportLoadError());
  const loadKey = loaded || committed ? null : `${props.uri}:${generation}`;
  useEffect(() => {
    const watchdog = createAndroidWebViewLoadWatchdog(
      Platform.OS,
      loadKey === null ? null : props.uri,
      onLoadTimeout,
    );
    loadWatchdog.current = watchdog;
    return () => {
      watchdog?.stop();
      if (loadWatchdog.current === watchdog) loadWatchdog.current = null;
    };
  }, [loadKey, props.uri]);
  useEffect(() => {
    if (shownTheme.current === null || shownTheme.current === theme) return;
    shownTheme.current = theme;
    post.current?.(htmlRenderThemeMessage(theme));
  }, [theme]);
  const restart = () => {
    crashes.current += 1;
    if (crashes.current > 1) {
      reportLoadError();
      return;
    }
    setSelected("");
    shownTheme.current = null;
    setCommitted(false);
    setLoaded(false);
    setOverflow(NO_OVERFLOW);
    setGeneration((value) => value + 1);
  };
  return (
    <View
      ref={container}
      layout={
        props.nested
          ? { flex: 1 }
          : {
              flex: 1,
              paddingLeft: FULL_SCREEN_GUTTER,
              paddingRight: FULL_SCREEN_GUTTER,
              paddingBottom: bottomInset,
            }
      }
      style={props.nested ? undefined : { background: theme.variables["--background"] }}
    >
      <WebView
        key={generation}
        source={{ url: props.uri + htmlRenderThemeFragment(initialTheme) }}
        layout={{ flex: 1 }}
        opensLinksExternally
        nested={props.nested}
        scrollEnabled={!props.nested || overflow.x || overflow.y}
        injectedScript={(props.nested ? OVERFLOW_SCRIPT : "") + HTML_RENDER_NATIVE_SELECTION_SCRIPT}
        onAttach={(send) => {
          post.current = send;
          return () => {
            if (post.current === send) post.current = null;
          };
        }}
        onLoadCommit={(url) => {
          if (erroredGeneration.current === generation) return;
          if (loadWatchdog.current?.noteCommit(url)) setCommitted(true);
        }}
        onLoadProgress={(progress) => {
          if (erroredGeneration.current === generation) return;
          loadWatchdog.current?.noteProgress(progress);
        }}
        onLoadEnd={() => {
          if (erroredGeneration.current === generation) return;
          loadWatchdog.current?.stop();
          setLoaded(true);
          props.onLoad();
          shownTheme.current = theme;
          if (theme !== initialTheme) post.current?.(htmlRenderThemeMessage(theme));
        }}
        onLoadError={reportLoadError}
        onTerminate={restart}
        onMessage={(data) => {
          const message = parseMessage(data);
          const selection = readHtmlRenderSelection(message);
          if (selection !== undefined) setSelected(selection?.text ?? "");
          if (selection && props.nested && container.current) {
            const frame = container.current.getFrameInWindow();
            const screen = root.view.getFrameInWindow();
            setCiteTop(
              htmlRenderCiteTop({
                selection,
                frame: { top: frame.y, height: frame.height },
                screen: { top: screen.y, height: screen.height },
              }),
            );
          }
          const next = props.nested ? readOverflowMessage(message) : null;
          if (next !== null) setOverflow(next);
        }}
      />
      {props.onCite && selected ? (
        <Pressable
          layout={{
            position: "absolute",
            top: props.nested ? citeTop : top + 8,
            right: 12,
            padding: 10,
            minHeight: HTML_RENDER_CITE_HEIGHT,
            justifyContent: "center",
          }}
          style={{ background: colors.card, cornerRadius: 10 }}
          onPress={() => {
            if (selected.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) {
              alert(
                m(msg("Quote is too long")),
                m(
                  msg`Select up to ${{ max: ASSISTANT_CITATION_MAX_TEXT_LENGTH.toLocaleString(currentFormattingLocale()) }} characters to cite.`,
                ),
              );
              return;
            }
            if (props.onCite?.(selected)) setSelected("");
          }}
        >
          <Text color={colors.foreground}>
            {m(msg({ context: "verb, quote selected text" })`Cite`)}
          </Text>
        </Pressable>
      ) : null}
      {loaded || committed ? null : (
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

/** A page's URL while it can be shown. A failed load is tried once more by itself. */
function useHtmlRenderPage(environmentId: EnvironmentId, resource: AssetResource) {
  const asset = useAssetUrlState(environmentId, resource);
  // Signed URLs are re-minted periodically; following them would reload the page.
  const [uri, setUri] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  if (!refreshing && uri === null && asset._tag === "Success") {
    setUri(asset.url);
    if (failed) setFailed(false);
  }
  const [attempt, setAttempt] = useState(0);
  const retried = useRef(false);
  const loaded = useRef(false);
  const refreshController = useRef<AbortController | null>(null);
  useEffect(() => () => refreshController.current?.abort(), []);
  const startRefresh = () => {
    refreshController.current?.abort();
    const controller = new AbortController();
    refreshController.current = controller;
    loaded.current = false;
    setRefreshing(true);
    setFailed(false);
    void refreshAssetUrlWithTimeout((signal) => refreshAssetUrl(environmentId, resource, signal), {
      signal: controller.signal,
    }).then((next) => {
      if (refreshController.current !== controller || controller.signal.aborted) return;
      refreshController.current = null;
      setRefreshing(false);
      if (next === null) {
        setFailed(true);
        return;
      }
      setUri(next);
      setAttempt((value) => value + 1);
    });
  };
  const handleLoadError = () => {
    if (refreshController.current !== null) return;
    if (retried.current) {
      setFailed(true);
      return;
    }
    retried.current = true;
    startRefresh();
  };
  const reload = () => {
    retried.current = false;
    startRefresh();
  };
  const pageFailed = failed || (!refreshing && uri === null && asset._tag === "Failure");
  return {
    uri: failed || refreshing ? null : uri,
    key: `${uri}:${attempt}`,
    failed: pageFailed,
    handleLoad: () => {
      loaded.current = true;
    },
    handleLoadError,
    /** Loads a page again that failed or has not finished. */
    handleNewSession: () => {
      if (!pageFailed && !refreshing && (uri === null || loaded.current)) return;
      retried.current = false;
      startRefresh();
    },
    reload,
  };
}

/** Mounted only for a page that failed: a thread can show many that need not follow the connection. */
function NewSessionListener(props: {
  readonly environmentId: EnvironmentId;
  readonly onSession: () => void;
}) {
  useNewSession(props.environmentId, props.onSession);
  return null;
}

function PageUnavailable(props: { readonly onReload: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <Pressable
      onPress={props.onReload}
      layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}
    >
      <Text fontSize={14} color={theme.muted}>
        {m(msg("Page unavailable"))}
      </Text>
    </Pressable>
  );
}

/** apps/mobile's ThreadHtmlRender: the page at its measured height, with a full-screen button. */
export function TimelineHtmlRender(props: {
  readonly citeItemId: TurnItemId | undefined;
  readonly canQuote: boolean;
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
  const page = useHtmlRenderPage(props.environmentId, resource);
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
        {page.uri !== null ? (
          <Pressable
            onPress={() =>
              navigation.navigate("HtmlRender", {
                environmentId: props.environmentId,
                threadId: props.threadId,
                ...(props.citeItemId ? { citeItemId: props.citeItemId } : {}),
                attachmentId,
                title,
              })
            }
            accessibilityTitle={m(msg`Open ${{ title }}`)}
            layout={{
              width: 28,
              height: 28,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
            }}
            style={{
              background: themeColorWithAlpha(theme.card, 0.8),
              borderColor: themeColorWithAlpha(theme.border, 0.6),
              cornerRadius: 14,
            }}
          >
            <Icon name="arrow.up.left.and.arrow.down.right" size={12} color={theme.iconSubtle} />
          </Pressable>
        ) : null}
      </View>
      <View layout={{ height }}>
        {page.uri !== null ? (
          <HtmlRenderFrame
            key={page.key}
            uri={page.uri}
            onCite={
              props.citeItemId && props.canQuote
                ? (text) =>
                    insertComposerCitation(
                      props,
                      htmlRenderCitation(props, props.citeItemId!, text),
                    )
                : undefined
            }
            nested
            onLoad={page.handleLoad}
            onLoadError={page.handleLoadError}
          />
        ) : page.failed ? (
          <>
            <NewSessionListener
              environmentId={props.environmentId}
              onSession={page.handleNewSession}
            />
            <PageUnavailable onReload={page.reload} />
          </>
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
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const theme = useTheme();
  const params = useRoute().params as DetailRoutes["HtmlRender"];
  const locked = useComposerQuoteLocked(params);
  const resource = htmlRenderResource(params.attachmentId, params.title);
  const page = useHtmlRenderPage(params.environmentId, resource);
  // Reload an unfinished or failed load as soon as the environment reconnects.
  useNewSession(params.environmentId, page.handleNewSession);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {page.uri !== null ? (
        <HtmlRenderFrame
          key={page.key}
          uri={page.uri}
          onCite={
            params.citeItemId && !locked
              ? (text) => {
                  const inserted = insertComposerCitation(
                    params,
                    htmlRenderCitation(params, params.citeItemId!, text),
                  );
                  if (inserted) navigation.goBack();
                  return inserted;
                }
              : undefined
          }
          nested={false}
          onLoad={page.handleLoad}
          onLoadError={page.handleLoadError}
        />
      ) : page.failed ? (
        <PageUnavailable onReload={page.reload} />
      ) : (
        <View layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator />
        </View>
      )}
    </View>
  );
}
