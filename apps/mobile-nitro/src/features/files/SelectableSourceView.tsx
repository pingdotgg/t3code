import { selectableSourceHtml, selectableSourceScript } from "@t3tools/client-runtime/file-preview";
import { msg } from "gt-i18n";
import { useMemo } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { resolveCodeSurfaceMetrics } from "../../state/preferences.logic.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { WebView } from "../../ui/WebView.tsx";

/**
 * A file's text as one page, so a selection can span all of it. SourceView's rows and rendered
 * Markdown are separate native texts.
 */
export function SelectableSourceView(props: {
  readonly contents: string;
  readonly wordWrap: boolean;
  /** Shown above the text, e.g. that only part of the file loaded. */
  readonly notice?: string;
  /** A 1-based line to open at. */
  readonly initialLine?: number;
  /** The web view's process died, so there is nothing left to select. */
  readonly onTerminate: () => void;
}) {
  const { contents, wordWrap, notice, initialLine } = props;
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right", "top");
  const { fontSize, rowHeight } = resolveCodeSurfaceMetrics(
    useAppearanceTypography().appearance.codeFontSize,
  );
  const { foreground, primary: selection } = theme;
  // A new source object loads the page again, and with it goes the selection.
  const source = useMemo(
    () => ({
      html: selectableSourceHtml(contents, {
        foreground,
        selection,
        fontSize,
        rowHeight,
        wordBreak: wordWrap,
        longLineNote: m(
          msg("This line is too long for screen readers. Disable line wrapping to read it."),
        ),
      }),
    }),
    [contents, foreground, selection, fontSize, rowHeight, wordWrap, m],
  );
  return (
    <View layout={{ flex: 1, paddingLeft: insets.left, paddingRight: insets.right }}>
      {notice === undefined ? null : (
        <View
          layout={{
            paddingTop: insets.top + 8,
            paddingBottom: 8,
            paddingLeft: 12,
            paddingRight: 12,
          }}
        >
          <Text fontSize={13} color={theme.warningForeground}>
            {notice}
          </Text>
        </View>
      )}
      <WebView
        source={source}
        allowedURLs={["about:blank"]}
        ephemeral
        injectedScript={selectableSourceScript(
          initialLine !== undefined && initialLine > 0 ? Math.floor(initialLine) - 1 : null,
        )}
        onTerminate={props.onTerminate}
        layout={{ flex: 1 }}
      />
    </View>
  );
}
