import { msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useUnadjustedBottomInset } from "../../ui/bottomInsets.ts";
import { useTheme } from "../../ui/theme.ts";
import { WebView } from "../../ui/WebView.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";

function svgDocument(svg: string, background: string): string {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=6,user-scalable=yes"><style>html,body{margin:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:${background};overflow:auto;}svg{max-width:100%;max-height:100%;height:auto;width:auto;display:block;}</style></head><body>${svg}</body></html>`;
}

/** Crisp, pinch-zoomable sandboxed SVG viewer (JavaScript disabled). */
export function SvgFilePreview(props: {
  readonly svg?: string | null;
  readonly url?: string | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const bottomInset = useUnadjustedBottomInset();
  const [failed, setFailed] = useState(false);

  const source = useMemo(() => {
    if (props.svg !== undefined && props.svg !== null) {
      return { html: svgDocument(props.svg, theme.card) };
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
    <View layout={{ flex: 1, paddingBottom: bottomInset }} style={{ background: theme.card }}>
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
