import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { WebView } from "../../ui/WebView.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";

/** apps/mobile's WorkspaceFileWebPreview: an HTML file rendered from its signed URL. */
export function HtmlFilePreview(props: { readonly url: string | null }) {
  const theme = useTheme();
  const m = useMessages();
  // A re-signed URL must not reload the page and lose its scroll position.
  const [url, setUrl] = useState(props.url);
  if (url === null && props.url !== null) setUrl(props.url);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [generation, setGeneration] = useState(0);
  // The reload takes the freshest signature, since the first may have expired.
  const reload = () => {
    if (props.url !== null) setUrl(props.url);
    setFailed(false);
    setLoading(true);
    setGeneration((value) => value + 1);
  };

  if (failed) {
    return (
      <View layout={{ alignItems: "center", gap: 16 }}>
        <ListMessage
          icon="doc.richtext"
          title={m(msg("No preview for this file"))}
          detail={m(msg("The file could not be rendered."))}
        />
        <Button label={m(msg("Try again"))} tone="secondary" onPress={reload} />
      </View>
    );
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {url === null ? null : (
        <WebView
          key={generation}
          source={{ url }}
          opensLinksExternally
          onLoadEnd={() => setLoading(false)}
          onLoadError={() => setFailed(true)}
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
