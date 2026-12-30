import { epubPreviewUrl } from "@t3tools/shared/filePreview";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";
import {
  useContentBottomInset,
  useContentTopInset,
  useUnadjustedBottomInset,
} from "../../components/ui/useBarInset";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { useAndroidWebViewLoadWatchdog, useCutWebViewLoad } from "../../lib/useCutWebViewLoad";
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
  const handleLoadError = () => {
    if (errored.current) return;
    errored.current = true;
    setSettled(true);
    setFailed(true);
    props.onLoadError?.();
  };
  const watchdog = useAndroidWebViewLoadWatchdog(
    url,
    settled || failed ? null : 0,
    handleLoadError,
  );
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
      className="relative flex-1 bg-sheet"
      style={{ flex: 1, paddingTop: header, paddingBottom: bottom }}
    >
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
          const data = event.nativeEvent.data;
          if (data !== "unavailable" && data !== "ready") return;
          watchdog.stop();
          setSettled(true);
          if (data === "unavailable") setFailed(true);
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
          if (!errored.current && watchdog.noteCommit(event.nativeEvent.url)) setSettled(true);
        }}
        onLoadProgress={(event) => {
          cutLoad.handleLoadProgress(event);
          if (!errored.current) watchdog.noteProgress(event.nativeEvent.progress);
        }}
        onLoad={(event) => void (errored.current || event.nativeEvent.loading || props.onLoad?.())}
        onLoadEnd={() => {
          watchdog.stop();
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
        <View pointerEvents="none" className="absolute inset-x-0" style={{ top: header, bottom }}>
          <FilePreviewLoading message={gt`Loading file...`} />
        </View>
      )}
    </View>
  );
}
