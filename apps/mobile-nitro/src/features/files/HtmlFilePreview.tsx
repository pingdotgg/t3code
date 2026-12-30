import {
  type AndroidWebViewLoadWatchdog,
  createAndroidWebViewLoadWatchdog,
} from "@t3tools/client-runtime/file-preview";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useUnloadedAssetUrl } from "../../state/assets.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { useUnadjustedBottomInset } from "../../ui/bottomInsets.ts";
import { useTheme } from "../../ui/theme.ts";
import { WebView } from "../../ui/WebView.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";

/** apps/mobile's WorkspaceFileWebPreview: an HTML file rendered from its signed URL. */
export function HtmlFilePreview(props: { readonly url: string | null }) {
  const file = useUnloadedAssetUrl(props.url);
  return <HtmlPage key={file.url} url={file.url} onLoaded={file.setLoaded} />;
}

function HtmlPage(props: {
  readonly url: string | null;
  readonly onLoaded: (loaded: boolean) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const bottomInset = useUnadjustedBottomInset();
  const { url } = props;
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [generation, setGeneration] = useState(0);
  const retried = useRef(false);
  const failedGeneration = useRef(-1);
  const loadWatchdog = useRef<AndroidWebViewLoadWatchdog | null>(null);
  // The reload takes the freshest signature, since the first may have expired.
  const reload = () => {
    loadWatchdog.current?.stop();
    props.onLoaded(false);
    setFailed(false);
    setLoading(true);
    setGeneration((value) => value + 1);
  };

  const handleLoadError = () => {
    if (failedGeneration.current === generation) return;
    failedGeneration.current = generation;
    loadWatchdog.current?.stop();
    if (retried.current) return setFailed(true);
    retried.current = true;
    reload();
  };

  const onLoadTimeout = useEffectEvent(handleLoadError);
  const loadKey = loading && !failed && url !== null ? `${url}:${generation}` : null;
  useEffect(() => {
    const watchdog = createAndroidWebViewLoadWatchdog(
      Platform.OS,
      loadKey === null ? null : url,
      onLoadTimeout,
    );
    loadWatchdog.current = watchdog;
    return () => {
      watchdog?.stop();
      if (loadWatchdog.current === watchdog) loadWatchdog.current = null;
    };
  }, [loadKey, url]);

  if (failed) {
    return (
      <View layout={{ alignItems: "center", gap: 16 }}>
        <ListMessage
          icon="doc.richtext"
          title={m(msg("No preview for this file"))}
          detail={m(msg("The file could not be rendered."))}
        />
        <Button
          label={m(msg("Try again"))}
          tone="secondary"
          onPress={() => {
            retried.current = false;
            reload();
          }}
        />
      </View>
    );
  }

  return (
    <View layout={{ flex: 1, paddingBottom: bottomInset }} style={{ background: theme.screen }}>
      {url === null ? null : (
        <WebView
          key={generation}
          source={{ url }}
          opensLinksExternally
          onLoadCommit={(commitUrl) => {
            if (failedGeneration.current === generation) return;
            if (loadWatchdog.current?.noteCommit(commitUrl)) setLoading(false);
          }}
          onLoadProgress={(progress) => {
            if (failedGeneration.current === generation) return;
            loadWatchdog.current?.noteProgress(progress);
          }}
          onLoadEnd={() => {
            // Android ends a load that failed as well.
            if (failedGeneration.current === generation) return;
            loadWatchdog.current?.stop();
            setLoading(false);
            props.onLoaded(true);
          }}
          onLoadError={handleLoadError}
          onTerminate={reload}
          layout={{ flex: 1 }}
        />
      )}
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
