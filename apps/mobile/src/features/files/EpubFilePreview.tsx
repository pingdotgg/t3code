import {
  type AndroidWebViewLoadWatchdog,
  createAndroidWebViewLoadWatchdog,
} from "@t3tools/client-runtime/file-preview";
import { epubPreviewUrl } from "@t3tools/shared/filePreview";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { WebView } from "react-native-webview";
import {
  useContentBottomInset,
  useContentTopInset,
  useUnadjustedBottomInset,
} from "../../components/ui/useBarInset";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { useCutWebViewLoad } from "../../lib/useCutWebViewLoad";
import { FilePreviewLoading, FilePreviewNotice } from "./FilePreviewFeedback";

export function EpubFilePreview(props: {
  readonly uri: string | null;
  readonly name: string;
  readonly onLoad?: () => void;
  readonly onLoadError?: () => void;
}) {
  const gt = useGT();
  const header = useContentTopInset();
  const bottom = useContentBottomInset() + useUnadjustedBottomInset();
  const url = props.uri ? epubPreviewUrl(props.uri, props.name) : null;
  const [failed, setFailed] = useState(false);
  const [settled, setSettled] = useState(false);
  const errored = useRef(false);
  const loadWatchdog = useRef<AndroidWebViewLoadWatchdog | null>(null);
  const handleLoadError = () => {
    if (errored.current) return;
    errored.current = true;
    loadWatchdog.current?.stop();
    setSettled(true);
    setFailed(true);
    props.onLoadError?.();
  };
  const onLoadTimeout = useEffectEvent(handleLoadError);
  const watchdogUrl = settled || failed ? null : url;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bounds a silent Android WebView load until the document commits or makes progress
  useEffect(() => {
    const watchdog = createAndroidWebViewLoadWatchdog(Platform.OS, watchdogUrl, onLoadTimeout);
    loadWatchdog.current = watchdog;
    return () => {
      watchdog?.stop();
      if (loadWatchdog.current === watchdog) loadWatchdog.current = null;
    };
  }, [watchdogUrl]);
  const cutLoad = useCutWebViewLoad(handleLoadError);
  if (!props.uri) return <FilePreviewLoading message={gt`Loading file...`} />;
  if (!url || failed) {
    return (
      <View className="flex-1 bg-sheet" style={{ paddingTop: header }}>
        <FilePreviewNotice title={gt`No preview for this file`}>
          {gt`The file could not be rendered.`}
        </FilePreviewNotice>
      </View>
    );
  }
  const page = url.split("#", 1)[0];
  return (
    <View
      className="flex-1 bg-sheet"
      style={{ flex: 1, paddingTop: header, paddingBottom: bottom }}
    >
      <View className="relative flex-1">
        <WebView
          source={{ uri: url }}
          originWhitelist={["*"]}
          accessibilityLabel={props.name}
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction
          allowFileAccess={false}
          mixedContentMode="never"
          textZoom={100}
          injectedJavaScript={
            'window.ReactNativeWebView.postMessage(document.getElementById("t3-epub-preview") ? "ready" : "unavailable"); true;'
          }
          onMessage={(event) => {
            if (event.nativeEvent.data === "unavailable") {
              loadWatchdog.current?.stop();
              setSettled(true);
              setFailed(true);
            } else if (event.nativeEvent.data === "ready") {
              loadWatchdog.current?.stop();
              setSettled(true);
            }
          }}
          onShouldStartLoadWithRequest={(request) =>
            request.url === "about:srcdoc" ||
            request.url === "about:blank" ||
            request.url.split("#", 1)[0] === page
          }
          onOpenWindow={(event) => {
            void tryOpenWebLink(event.nativeEvent.targetUrl, "file-preview");
          }}
          onLoadStart={(event) => {
            cutLoad.handleLoadStart();
            if (errored.current) return;
            // On Android, react-native-webview emits onLoadStart from doUpdateVisitedHistory after commit.
            if (loadWatchdog.current?.noteCommit(event.nativeEvent.url)) setSettled(true);
          }}
          onLoadProgress={(event) => {
            cutLoad.handleLoadProgress(event);
            if (errored.current) return;
            loadWatchdog.current?.noteProgress(event.nativeEvent.progress);
          }}
          onLoad={(event) => {
            if (errored.current) return;
            if (!event.nativeEvent.loading) props.onLoad?.();
          }}
          onLoadEnd={() => {
            loadWatchdog.current?.stop();
            setSettled(true);
            cutLoad.handleLoadEnd();
          }}
          onError={handleLoadError}
          onHttpError={(event) => {
            if (event.nativeEvent.url.split("#", 1)[0] === page) handleLoadError();
          }}
          style={{ flex: 1, backgroundColor: "transparent" }}
        />
        {settled ? null : (
          <View pointerEvents="none" className="absolute inset-0">
            <FilePreviewLoading message={gt`Loading file...`} />
          </View>
        )}
      </View>
    </View>
  );
}
