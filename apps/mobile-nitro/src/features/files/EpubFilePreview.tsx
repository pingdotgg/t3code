import { epubPreviewUrl } from "@t3tools/shared/filePreview";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { useTheme } from "../../ui/theme.ts";
import { WebView } from "../../ui/WebView.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";

/** apps/mobile's EpubFilePreview: renders the server's EPUB reader page inside WebView. */
export function EpubFilePreview(props: { readonly url: string | null; readonly name: string }) {
  const theme = useTheme();
  const m = useMessages();
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const readerUrl = props.url ? epubPreviewUrl(props.url, props.name) : null;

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
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <WebView
        key={readerUrl}
        source={{ url: readerUrl }}
        allowedURLs={["about:blank", "about:srcdoc", page]}
        opensLinksExternally
        injectedScript='window.ReactNativeWebView.postMessage(document.getElementById("t3-epub-preview") ? "ready" : "unavailable");'
        onMessage={(data) => {
          if (data === "unavailable") setFailed(true);
          else if (data === "ready") setLoading(false);
        }}
        onLoadEnd={() => setLoading(false)}
        onLoadError={() => setFailed(true)}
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
