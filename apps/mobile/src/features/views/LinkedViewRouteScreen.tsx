import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { HTML_RENDER_DEFAULT_FONTS } from "@t3tools/shared/htmlRender";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { EmptyState } from "../../components/ui/EmptyState";
import { LoadingStrip } from "../../components/ui/LoadingStrip";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { useNowMinuteMs } from "../../lib/clock";
import type { MobileThemeVariables } from "../../lib/mobileTheme";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";
import { assetEnvironment, useAssetUrlState } from "../../state/assets";
import { useEnvironmentServerConfig } from "../../state/entities";
import { WorkspaceFilePreviewError } from "../files/WorkspaceFilePreviewError";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { SettingsScreen } from "../settings/components/SettingsScreen";

// A URL this close to expiry is re-minted before the view loads, so its page outlives the visit.
const MIN_URL_LIFE_MS = 5 * 60_000;

// Inside a WebView the view is the top window, so `window.parent.postMessage` is the page's own
// `postMessage`. T3 messages go to React Native instead; everything else posts as before.
const FORWARD_T3_MESSAGES = `(function () {
  var post = window.postMessage.bind(window);
  window.postMessage = function (data) {
    if (data && typeof data === "object" && typeof data.type === "string" && data.type.indexOf("t3:") === 0) {
      window.ReactNativeWebView.postMessage(JSON.stringify(data));
      return;
    }
    return post.apply(window, arguments);
  };
})();
true;`;

/** The theme tokens web posts to a linked view, from the mobile theme's nearest colors. */
function themeTokens(variables: MobileThemeVariables): Record<string, string> {
  return {
    "--background": variables["--color-screen"],
    "--foreground": variables["--color-foreground"],
    "--card": variables["--color-card"],
    "--card-foreground": variables["--color-foreground"],
    "--muted": variables["--color-subtle"],
    "--muted-foreground": variables["--color-foreground-muted"],
    "--primary": variables["--color-primary"],
    "--primary-foreground": variables["--color-primary-foreground"],
    "--accent": variables["--color-secondary"],
    "--accent-foreground": variables["--color-secondary-foreground"],
    "--border": variables["--color-border"],
    "--ring": variables["--color-focus"],
    "--radius": "0.5rem",
    "--font-sans": HTML_RENDER_DEFAULT_FONTS.sans,
    "--font-mono": HTML_RENDER_DEFAULT_FONTS.mono,
  };
}

export function LinkedViewRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly viewId: string;
}>) {
  const { environmentId, viewId } = route.params;
  const view = useEnvironmentServerConfig(environmentId)?.settings.linkedViews.find(
    (candidate) => candidate.id === viewId,
  );
  return (
    <SettingsScreen title={view?.label ?? viewId}>
      <LinkedViewContent key={`${environmentId}:${viewId}`} {...route.params} />
    </SettingsScreen>
  );
}

function LinkedViewContent(props: {
  readonly environmentId: EnvironmentId;
  readonly viewId: string;
}) {
  const gt = useGT();
  const resource = { _tag: "linked-view" as const, viewId: props.viewId };
  const state = useAssetUrlState(props.environmentId, resource);
  const urlAtom = assetEnvironment.createUrl({
    environmentId: props.environmentId,
    input: { resource },
  });
  const result = useAtomValue(urlAtom);
  const refresh = useAtomRefresh(urlAtom);
  const now = useNowMinuteMs(false);
  const minted = AsyncResult.isSuccess(result) ? result.value : null;
  // The URL cached when this visit began may be one an earlier visit left near expiry.
  const [cachedAtOpen] = useState(minted);
  const lasts = minted !== null && minted.expiresAt - now > MIN_URL_LIFE_MS;
  const remint = minted !== null && minted === cachedAtOpen && !lasts && !result.waiting;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the asset URL store for a new signed URL when the cached one expires before this visit could use it
  useEffect(() => {
    if (remint) refresh();
  }, [remint, refresh]);
  const freshUrl =
    state._tag === "Success" && (lasts || (minted !== cachedAtOpen && !result.waiting))
      ? state.url
      : null;
  // The page keeps the URL it loaded; a re-mint later in the visit would reload it.
  const [shownUrl, setShownUrl] = useState<string | null>(null);
  if (shownUrl === null && freshUrl !== null) setShownUrl(freshUrl);
  const [loadError, setLoadError] = useState<string | null>(null);
  const retry = () => {
    setLoadError(null);
    setShownUrl(null);
    refresh();
  };

  if (loadError !== null) {
    return <LinkedViewError title={gt`Could not load view`} detail={loadError} onRetry={retry} />;
  }
  if (shownUrl !== null) {
    return <LinkedViewWebView url={shownUrl} onLoadError={setLoadError} />;
  }
  if (state._tag === "Failure") {
    if (state.reason === "disconnected") {
      return (
        <WorkspaceFilePreviewError
          environmentId={props.environmentId}
          reason="disconnected"
          onRetry={retry}
        />
      );
    }
    const error = Option.getOrUndefined(AsyncResult.error(result));
    const reason =
      typeof error === "object" && "_tag" in error && error._tag === "AssetLinkedViewError"
        ? error.reason
        : null;
    const detail =
      reason === null
        ? gt`The view could not be opened.`
        : reason === "not-found"
          ? gt`This environment has no linked view “${{ viewId: props.viewId }}”.`
          : gt`The environment could not read its settings.`;
    return <LinkedViewError title={gt`View unavailable`} detail={detail} onRetry={retry} />;
  }
  return (
    <View className="flex-1 items-center justify-center">
      <AppActivityIndicator />
    </View>
  );
}

function LinkedViewError(props: {
  readonly title: string;
  readonly detail: string;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  return (
    <View className="flex-1 items-center justify-center px-6">
      <EmptyState
        title={props.title}
        detail={props.detail}
        actionLabel={gt`Try again`}
        onAction={props.onRetry}
      />
    </View>
  );
}

function LinkedViewWebView(props: {
  readonly url: string;
  readonly onLoadError: (message: string) => void;
}) {
  const gt = useGT();
  const headerInset = useContentTopInset();
  const theme = useUniwindTheme();
  const selectDetail = useSelectWorkspaceDetail();
  const webView = useRef<WebView<object>>(null);
  const [loadProgress, setLoadProgress] = useState(0);

  // The view listens for T3's theme on `message`, as it does inside web's frame.
  const sendTheme = () => {
    const message = JSON.stringify({ type: "t3:theme", tokens: themeTokens(theme) });
    webView.current?.injectJavaScript(
      `window.dispatchEvent(new MessageEvent("message", { data: ${message}, source: window })); true;`,
    );
  };

  const onMessage = (event: WebViewMessageEvent) => {
    let data: unknown;
    try {
      data = JSON.parse(event.nativeEvent.data);
    } catch {
      // The forwarding shim only sends JSON, so anything else came from the page itself.
      return;
    }
    if (
      typeof data === "object" &&
      data !== null &&
      "type" in data &&
      data.type === "t3:open-thread" &&
      "environmentId" in data &&
      typeof data.environmentId === "string" &&
      "threadId" in data &&
      typeof data.threadId === "string"
    ) {
      selectDetail({
        name: "Thread",
        params: { environmentId: data.environmentId, threadId: data.threadId },
      });
    }
  };

  return (
    <View className="relative flex-1">
      <WebView<object>
        ref={webView}
        source={{ uri: props.url }}
        // react-native-webview defaults to "never", which starts the page under the header.
        contentInsetAdjustmentBehavior="automatic"
        decelerationRate={webViewDecelerationRate}
        originWhitelist={["*"]}
        allowsBackForwardNavigationGestures
        allowsInlineMediaPlayback
        setSupportMultipleWindows={false}
        injectedJavaScriptBeforeContentLoaded={FORWARD_T3_MESSAGES}
        onMessage={onMessage}
        startInLoadingState
        onLoadProgress={(event) => {
          setLoadProgress(event.nativeEvent.progress);
        }}
        onLoadStart={() => {
          setLoadProgress(0.05);
        }}
        onLoad={sendTheme}
        onLoadEnd={() => {
          setLoadProgress(0);
        }}
        onError={() => {
          props.onLoadError(gt`The view could not be loaded.`);
        }}
        onHttpError={(event) => {
          // T3's proxy answers 502 when the view's service cannot be reached.
          props.onLoadError(
            event.nativeEvent.statusCode === 502
              ? gt`The service behind this view is not answering.`
              : gt`The view could not be loaded.`,
          );
        }}
        onContentProcessDidTerminate={() => props.onLoadError(gt`The view stopped unexpectedly.`)}
        onRenderProcessGone={() => props.onLoadError(gt`The view stopped unexpectedly.`)}
        renderLoading={() => (
          <View className="absolute inset-0 items-center justify-center">
            <AppActivityIndicator />
          </View>
        )}
        style={{ flex: 1, backgroundColor: "transparent" }}
      />
      {loadProgress > 0 && loadProgress < 1 ? (
        <View pointerEvents="none" className="absolute inset-x-0" style={{ top: headerInset }}>
          <LoadingStrip progress={loadProgress} />
        </View>
      ) : null}
    </View>
  );
}
