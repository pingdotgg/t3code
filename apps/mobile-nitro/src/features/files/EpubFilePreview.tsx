import {
  type AndroidWebViewLoadWatchdog,
  createAndroidWebViewLoadWatchdog,
} from "@t3tools/client-runtime/file-preview";
import { epubPreviewUrl } from "@t3tools/shared/filePreview";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useUnloadedAssetUrl } from "../../state/assets.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { useUnadjustedBottomInset } from "../../ui/bottomInsets.ts";
import { useTheme } from "../../ui/theme.ts";
import { WebView } from "../../ui/WebView.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";

/** apps/mobile's EpubFilePreview: renders the server's EPUB reader page inside WebView. */
export function EpubFilePreview(props: { readonly url: string | null; readonly name: string }) {
  const file = useUnloadedAssetUrl(props.url);
  return (
    <EpubPage key={file.url} url={file.url} name={props.name} onLoad={() => file.setLoaded(true)} />
  );
}

function EpubPage(props: {
  readonly url: string | null;
  readonly name: string;
  readonly onLoad: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const bottomInset = useUnadjustedBottomInset();
  // A page that fails to load is tried once more by itself.
  const [attempt, setAttempt] = useState(0);
  const failed = attempt > 1;
  const failedAttempt = useRef(-1);
  const loadWatchdog = useRef<AndroidWebViewLoadWatchdog | null>(null);
  const [loading, setLoading] = useState(true);
  const readerUrl = props.url ? epubPreviewUrl(props.url, props.name) : null;
  const handleLoadError = () => {
    if (failedAttempt.current === attempt) return;
    failedAttempt.current = attempt;
    loadWatchdog.current?.stop();
    setLoading(true);
    setAttempt((value) => value + 1);
  };
  const onLoadTimeout = useEffectEvent(handleLoadError);
  const loadKey = loading && !failed && readerUrl !== null ? `${readerUrl}:${attempt}` : null;
  useEffect(() => {
    const watchdog = createAndroidWebViewLoadWatchdog(
      Platform.OS,
      loadKey === null ? null : readerUrl,
      onLoadTimeout,
    );
    loadWatchdog.current = watchdog;
    return () => {
      watchdog?.stop();
      if (loadWatchdog.current === watchdog) loadWatchdog.current = null;
    };
  }, [loadKey, readerUrl]);

  if (props.url === null) {
    return (
      <View layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12 }}>
        <ActivityIndicator />
        <Text fontSize={14} color={theme.muted}>
          {m(msg("Loading file..."))}
        </Text>
      </View>
    );
  }

  if (readerUrl === null || failed) {
    return (
      <ListMessage
        icon="book"
        title={m(msg("No preview for this file"))}
        detail={m(msg("The file could not be rendered."))}
      />
    );
  }

  const page = readerUrl.split("#", 1)[0] ?? readerUrl;

  return (
    <View layout={{ flex: 1, paddingBottom: bottomInset }} style={{ background: theme.screen }}>
      <WebView
        key={attempt}
        source={{ url: readerUrl }}
        allowedURLs={["about:blank", "about:srcdoc", page]}
        opensLinksExternally
        injectedScript='window.ReactNativeWebView.postMessage(document.getElementById("t3-epub-preview") ? "ready" : "unavailable");'
        onMessage={(data) => {
          if (failedAttempt.current === attempt) return;
          if (data === "unavailable") handleLoadError();
          else if (data === "ready") {
            loadWatchdog.current?.stop();
            setLoading(false);
            props.onLoad();
          }
        }}
        onLoadCommit={(commitUrl) => {
          if (failedAttempt.current === attempt) return;
          if (loadWatchdog.current?.noteCommit(commitUrl)) setLoading(false);
        }}
        onLoadProgress={(progress) => {
          if (failedAttempt.current === attempt) return;
          loadWatchdog.current?.noteProgress(progress);
        }}
        onLoadEnd={() => {
          if (failedAttempt.current === attempt) return;
          loadWatchdog.current?.stop();
          setLoading(false);
        }}
        onLoadError={handleLoadError}
        layout={{ flex: 1 }}
      />
      {loading ? (
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
          }}
          style={{ background: theme.screen }}
        >
          <ActivityIndicator />
          <Text fontSize={14} color={theme.muted}>
            {m(msg("Loading file..."))}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
