import { useAtomValue } from "@effect/atom-react";
import {
  decodeUndeclaredUtf8Html,
  normalizeDocumentUrl,
} from "@t3tools/client-runtime/file-preview";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { File } from "expo-file-system";
import { T, useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Platform, View } from "react-native";
import { WebView } from "react-native-webview";
import { SafeAreaView } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { FilePreviewLoading } from "./FilePreviewFeedback";
import { LoadingStrip } from "../../components/ui/LoadingStrip";
import { PdfPreview } from "../../components/PdfPreview";
import { ControlPill } from "../../components/ui/ControlPill";
import { useHardwareBack } from "../../lib/backHandler";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { useAndroidWebViewLoadWatchdog, useCutWebViewLoad } from "../../lib/useCutWebViewLoad";
import { isPdfPreviewUri } from "../../lib/pdfPreview";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";
import { useContentTopInset, useUnadjustedBottomInset } from "../../components/ui/useBarInset";

interface LoadHandlers {
  readonly onLoad?: (() => void) | undefined;
  readonly onLoadError?: (() => void) | undefined;
  readonly onRetry?: (() => void) | undefined;
}

/** Null when the web view can load the file by its URL. */
const localHtmlAtom = Atom.family((uri: string) =>
  Atom.make(
    Effect.promise(() => new File(uri).bytes().then(decodeUndeclaredUtf8Html, () => null)),
  ).pipe(Atom.withLabel("local-html-preview")),
);

export function WorkspaceFileWebPreview(props: LoadHandlers & { readonly uri: string | null }) {
  const gt = useGT();
  if (props.uri === null) {
    return <FilePreviewLoading message={gt`Preparing preview...`} background="card" />;
  }
  // WKWebView reads a local page that declares no encoding as Windows-1252; Android assumes UTF-8.
  if (Platform.OS === "ios" && props.uri.startsWith("file:")) {
    return <LocalHtmlPreview key={props.uri} {...props} uri={props.uri} />;
  }
  return <DocumentWebPreview key={props.uri} {...props} uri={props.uri} />;
}

function LocalHtmlPreview(props: LoadHandlers & { readonly uri: string }) {
  const gt = useGT();
  const html = useAtomValue(localHtmlAtom(props.uri));
  if (AsyncResult.isInitial(html)) {
    return <FilePreviewLoading message={gt`Preparing preview...`} background="card" />;
  }
  return <DocumentWebPreview {...props} html={AsyncResult.getOrElse(html, () => null)} />;
}

function isOtherSiteWebLink(url: string, documentUri: string): boolean {
  try {
    const target = new URL(url);
    return /^https?:$/.test(target.protocol) && target.origin !== new URL(documentUri).origin;
  } catch {
    return false;
  }
}

function DocumentWebPreview(
  props: LoadHandlers & { readonly uri: string; readonly html?: string | null },
) {
  const headerInset = useContentTopInset();
  const bottomInset = useUnadjustedBottomInset();
  const gt = useGT();
  const [loadProgress, setLoadProgress] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mainLoadFailed, setMainLoadFailed] = useState(false);
  const [linkedPdf, setLinkedPdf] = useState<string | null>(null);
  const [loadSettled, setLoadSettled] = useState(false);
  const [generation, setGeneration] = useState(0);
  const webViewRef = useRef<WebView<object>>(null);
  const retried = useRef(false);
  const erroredGeneration = useRef(-1);
  const failedSubUrl = useRef<string | null>(null);
  const committedUrl = useRef<string | null>(null);
  const activeLoadUrl = useRef(props.uri);
  const documentUrl = normalizeDocumentUrl(props.uri);
  const remount = () => {
    failedSubUrl.current = null;
    committedUrl.current = null;
    activeLoadUrl.current = props.uri;
    setMainLoadFailed(false);
    setLoadSettled(false);
    setLoadProgress(0);
    setLoadError(null);
    setGeneration((value) => value + 1);
  };
  const failLoad = (url: string, description?: string) => {
    const effectiveUrl = url || activeLoadUrl.current;
    const isMainDocument =
      !effectiveUrl ||
      normalizeDocumentUrl(effectiveUrl) === documentUrl ||
      committedUrl.current === null;
    if (isMainDocument) {
      if (erroredGeneration.current === generation) return;
      erroredGeneration.current = generation;
      props.onLoadError?.();
      if (props.onRetry && !retried.current) {
        retried.current = true;
        remount();
        return;
      }
      setMainLoadFailed(true);
    } else {
      // A page linked from the file can fail too, and must not reload the file.
      const normalized = normalizeDocumentUrl(effectiveUrl);
      if (failedSubUrl.current === normalized) return;
      failedSubUrl.current = normalized;
    }
    setLoadSettled(true);
    setLoadProgress(0);
    setLoadError(description || gt`The file could not be rendered.`);
  };
  const watchdog = useAndroidWebViewLoadWatchdog(
    props.uri,
    mainLoadFailed || props.html != null || isPdfPreviewUri(props.uri) ? null : generation,
    () => {
      webViewRef.current?.stopLoading?.();
      failLoad(activeLoadUrl.current);
    },
  );
  const handleLoadError = (url: string, description?: string) => {
    watchdog.stop();
    failLoad(url, description);
  };
  const cutLoad = useCutWebViewLoad(handleLoadError);

  useHardwareBack(linkedPdf !== null, () => {
    setLinkedPdf(null);
    return true;
  });

  if (isPdfPreviewUri(props.uri)) {
    return (
      <View className="flex-1" style={{ paddingTop: headerInset }}>
        <View className="flex-1 bg-card" style={{ paddingBottom: bottomInset }}>
          <PdfPreview uri={props.uri} />
        </View>
      </View>
    );
  }

  if (mainLoadFailed) {
    return (
      <View
        className="flex-1 items-center justify-center bg-card px-6"
        style={{ paddingTop: headerInset, paddingBottom: bottomInset }}
      >
        <EmptyState
          title={gt`No preview for this file`}
          detail={loadError ?? gt`The file could not be rendered.`}
          actionLabel={gt`Try again`}
          onAction={() => {
            retried.current = false;
            if (props.onRetry) props.onRetry();
            else remount();
          }}
        />
      </View>
    );
  }

  return (
    <View className="relative flex-1 bg-card">
      {linkedPdf ? (
        <View className="flex-1" style={{ paddingTop: headerInset }}>
          <PdfPreview key={linkedPdf} uri={linkedPdf} />
          <SafeAreaView edges={["bottom"]} className="border-t border-border px-4 py-2">
            <ControlPill
              label={gt`Back to document`}
              variant="pill"
              onPress={() => setLinkedPdf(null)}
            />
          </SafeAreaView>
        </View>
      ) : null}
      <View
        className="relative flex-1"
        style={linkedPdf ? { display: "none" } : { paddingBottom: bottomInset }}
      >
        <WebView
          key={generation}
          ref={webViewRef}
          source={
            props.html == null ? { uri: props.uri } : { html: props.html, baseUrl: props.uri }
          }
          // react-native-webview defaults to "never", which starts the page under the header.
          contentInsetAdjustmentBehavior="automatic"
          decelerationRate={webViewDecelerationRate}
          originWhitelist={["*"]}
          allowsBackForwardNavigationGestures
          allowsFullscreenVideo
          allowsInlineMediaPlayback
          setSupportMultipleWindows={false}
          onShouldStartLoadWithRequest={(request) => {
            if (request.isTopFrame !== false && isPdfPreviewUri(request.url)) {
              setLinkedPdf(request.url);
              return false;
            }
            if (request.isTopFrame !== false && isOtherSiteWebLink(request.url, props.uri)) {
              void tryOpenWebLink(request.url, "file-preview");
              return false;
            }
            if (
              request.isTopFrame !== false &&
              erroredGeneration.current !== generation &&
              props.html == null &&
              /^https?:/i.test(request.url)
            ) {
              const normalized = normalizeDocumentUrl(request.url);
              const isSameFragment =
                request.url.includes("#") && normalized === (committedUrl.current ?? documentUrl);
              const isSamePending =
                (!loadSettled || watchdog.isArmed()) &&
                normalized === normalizeDocumentUrl(activeLoadUrl.current);
              if (!isSameFragment && !isSamePending) {
                failedSubUrl.current = null;
                activeLoadUrl.current = request.url;
                setLoadError(null);
                setLoadProgress(0.05);
                if (watchdog.arm(request.url) !== null) setLoadSettled(false);
              }
            }
            return true;
          }}
          onLoadProgress={(event) => {
            if (erroredGeneration.current === generation) return;
            cutLoad.handleLoadProgress(event);
            if (failedSubUrl.current === null) watchdog.noteProgress(event.nativeEvent.progress);
            setLoadProgress(event.nativeEvent.progress);
          }}
          onLoadStart={(event) => {
            if (erroredGeneration.current === generation) return;
            const eventUrl = event?.nativeEvent?.url;
            // Android emits onLoadStart after onHttpError for the same URL; keep the banner.
            if (
              failedSubUrl.current !== null &&
              (!eventUrl || normalizeDocumentUrl(eventUrl) === failedSubUrl.current)
            ) {
              return;
            }
            cutLoad.handleLoadStart();
            if (watchdog.noteCommit(eventUrl)) {
              committedUrl.current = normalizeDocumentUrl(eventUrl || activeLoadUrl.current);
              setLoadSettled(true);
            } else if (eventUrl && loadSettled) {
              committedUrl.current = normalizeDocumentUrl(eventUrl);
            }
            failedSubUrl.current = null;
            setLoadProgress(0.05);
            setLoadError(null);
          }}
          onLoad={(event) => {
            if (erroredGeneration.current === generation || event.nativeEvent.loading) return;
            if (failedSubUrl.current === null) props.onLoad?.();
          }}
          onLoadEnd={(event) => {
            if (erroredGeneration.current === generation) return;
            const eventUrl = event?.nativeEvent?.url;
            if (
              eventUrl &&
              watchdog.isArmed() &&
              normalizeDocumentUrl(eventUrl) !== normalizeDocumentUrl(activeLoadUrl.current)
            ) {
              return;
            }
            watchdog.stop();
            if (failedSubUrl.current === null) {
              committedUrl.current = normalizeDocumentUrl(eventUrl || activeLoadUrl.current);
            }
            setLoadSettled(true);
            cutLoad.handleLoadEnd();
            setLoadProgress(0);
          }}
          onError={(event) => handleLoadError(event.nativeEvent.url, event.nativeEvent.description)}
          onHttpError={(event) => handleLoadError(event.nativeEvent.url)}
          style={{ flex: 1, backgroundColor: "transparent" }}
        />
        {loadSettled || loadError !== null ? null : (
          <View
            pointerEvents="none"
            className="absolute inset-0 items-center justify-center bg-card"
          >
            <AppActivityIndicator />
          </View>
        )}
        <View pointerEvents="box-none" className="absolute inset-x-0" style={{ top: headerInset }}>
          {loadProgress > 0 && loadProgress < 1 ? <LoadingStrip progress={loadProgress} /> : null}
          {loadError ? (
            <View className="border-b border-border bg-card px-4 py-2">
              <Text className="text-xs font-t3-bold text-foreground">
                <T>Preview failed</T>
              </Text>
              <Text className="mt-0.5 text-xs leading-snug text-foreground-muted">{loadError}</Text>
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
}
