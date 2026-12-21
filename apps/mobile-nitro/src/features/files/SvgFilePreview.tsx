import { msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";
import { WebView } from "../../ui/WebView.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { svgPreviewDocument } from "./svgPreviewDocument.ts";

/** Crisp, pinch-zoomable sandboxed SVG viewer (JavaScript disabled). */
export function SvgFilePreview(props: {
  readonly svg?: string | null;
  readonly url?: string | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [failed, setFailed] = useState(false);

  const source = useMemo(() => {
    if (props.svg !== undefined && props.svg !== null) {
      return { html: svgPreviewDocument(props.svg, theme.card) };
    }
    if (props.url !== undefined && props.url !== null) {
      return { url: props.url };
    }
    return null;
  }, [props.svg, props.url, theme.card]);

  if (source === null) {
    return <ListMessage icon="ellipsis" title={m(msg("Loading file..."))} />;
  }

  if (failed) {
    return (
      <ListMessage
        icon="exclamationmark.triangle"
        title={m(msg("No preview for this file"))}
        detail={m(msg("The file could not be rendered."))}
      />
    );
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.card }}>
      <WebView
        source={source}
        allowedURLs={["about:blank", ...(props.url ? [props.url] : [])]}
        javaScriptEnabled={false}
        ephemeral
        onLoadError={() => setFailed(true)}
        layout={{ flex: 1 }}
      />
    </View>
  );
}
