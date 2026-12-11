import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { useTheme } from "../../ui/theme.ts";
import { WebView } from "../../ui/WebView.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";

/** apps/mobile's WorkspaceFileWebPreview: a workspace HTML page shown in the app. */
export function HtmlFilePreview(props: { readonly url: string | null }) {
  const theme = useTheme();
  const m = useMessages();
  // Signed URLs are re-minted periodically; following them would reload the page.
  const [url, setUrl] = useState<string | null>(null);
  if (url === null && props.url !== null) setUrl(props.url);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <ListMessage
        icon="doc.richtext"
        title={m(msg("No preview for this file"))}
        detail={m(msg("The file could not be rendered."))}
      />
    );
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {url === null ? null : (
        <WebView
          source={{ url }}
          opensLinksExternally
          onLoadEnd={() => setLoading(false)}
          onLoadError={() => setFailed(true)}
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
