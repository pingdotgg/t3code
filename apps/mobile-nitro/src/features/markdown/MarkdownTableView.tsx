/* oxlint-disable react/no-array-index-key -- Parsed markdown table cells have stable positions and may contain identical values. */
import {
  estimateMarkdownTableColumnWidths,
  MOBILE_TABLE_LAYOUT,
  parseMarkdownTable,
  type MarkdownTableAlignment,
  type ParsedMarkdownTable,
} from "@t3tools/shared/mobileSurfaceStyle";
import { flattenThemeColor } from "@t3tools/shared/mobileTheme";
import { Fragment, type ReactNode } from "react";
import { ScrollView, ScrollViewContent, Text, type TextProps, View } from "nitro-ui-renderer";

import { resolveMarkdownFontSizes } from "../../state/preferences.logic.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { SurfaceFrame } from "../../ui/SurfaceFrame.tsx";
import { useTheme } from "../../ui/theme.ts";

const HAIRLINE = 0.5;
const INLINE_MARKDOWN_SYNTAX = /[*_~`[\]<$\\]|https?:\/\/|&(?:#\d+|#x[\da-f]+|[a-z]+);/i;
const TABLE_FRAME_LAYOUT = { marginTop: 4, marginBottom: 12 } as const;
const TABLE_SCROLL_LAYOUT = { flex: undefined, flexDirection: "row" } as const;
const TABLE_CONTENT_LAYOUT = {
  flexDirection: "column",
  minWidth: "100%",
  flexGrow: 1,
  flexShrink: 0,
} as const;
const ROW_LAYOUT = { flexDirection: "row" } as const;
const HORIZONTAL_RULE_LAYOUT = { height: HAIRLINE } as const;
const VERTICAL_RULE_LAYOUT = {
  width: HAIRLINE,
  alignSelf: "stretch",
  flexShrink: 0,
} as const;

function nitroTextAlignment(
  alignment: MarkdownTableAlignment | undefined,
): NonNullable<TextProps["textAlign"]> {
  if (alignment === "center") return "center";
  if (alignment === "right") return "end";
  return "start";
}

function hasInlineMarkdown(cell: string): boolean {
  return INLINE_MARKDOWN_SYNTAX.test(cell);
}

/**
 * Full-width markdown table inside the active surface style's well, matching web's proportional
 * columns, header treatment, row rules, and optional column rules.
 */
export function MarkdownTableView(props: {
  readonly markdown: string;
  readonly parsed?: ParsedMarkdownTable;
  readonly renderCellMarkdown: (
    cellMarkdown: string,
    isHeader: boolean,
    alignment: MarkdownTableAlignment,
  ) => ReactNode;
}) {
  const parsed = props.parsed ?? parseMarkdownTable(props.markdown);
  const theme = useTheme();
  const typography = useAppearanceTypography();
  if (parsed === null) return null;

  const sizes = resolveMarkdownFontSizes(
    typography.appearance.baseFontSize,
    typography.appearance.isCodeFontSizeCustom ? typography.appearance.codeFontSize : null,
  );
  const tableFontSize = Math.max(12, Math.round(sizes.body * 0.93));
  const tableLineHeight = Math.round(sizes.bodyLineHeight * 0.93);
  const colWidths = estimateMarkdownTableColumnWidths(parsed, {
    fontSize: tableFontSize,
    cellPaddingHorizontal: MOBILE_TABLE_LAYOUT.cellPaddingHorizontal,
  });

  const table = theme.surfaceTokens.table;
  const screen = theme.variables["--color-screen"];
  const bodyColor = flattenThemeColor(theme.variables["--color-md-body"], screen);
  const strongColor = flattenThemeColor(theme.variables["--color-md-strong"], screen);
  const headerBackground = table.headerOverlay === "transparent" ? undefined : table.headerOverlay;
  const headerFont = table.headerBold ? typography.uiFonts.bold : typography.uiFonts.medium;
  const bodyFont = typography.uiFonts.regular;

  const renderCells = (cells: ReadonlyArray<string>, rowKey: string, isHeader: boolean) => {
    const fontWeight = isHeader ? (table.headerBold ? "semibold" : "medium") : "regular";
    const color = isHeader && table.headerBold ? strongColor : bodyColor;
    const font = isHeader ? headerFont : bodyFont;
    return cells.map((cell, colIndex) => {
      const colWidth = colWidths[colIndex] ?? 64;
      const alignment = parsed.alignments[colIndex] ?? null;
      let content: ReactNode;
      if (hasInlineMarkdown(cell)) {
        const withBreaks = cell.includes("\n") ? cell.replace(/\n/g, "  \n") : cell;
        const cellMarkdown =
          parsed.refDefs.length > 0 && withBreaks.includes("[")
            ? `${withBreaks}\n\n${parsed.refDefs}`
            : withBreaks;
        content = props.renderCellMarkdown(cellMarkdown, isHeader, alignment);
      } else {
        content = (
          <Text
            fontSize={tableFontSize}
            lineHeight={tableLineHeight}
            fontWeight={fontWeight}
            {...(font === undefined ? {} : { font })}
            textAlign={nitroTextAlignment(alignment)}
            color={color}
            numberOfLines={0}
          >
            {cell}
          </Text>
        );
      }
      return (
        <Fragment key={`${rowKey}:c${colIndex}`}>
          {colIndex > 0 && table.columnRules ? (
            <View layout={VERTICAL_RULE_LAYOUT} style={{ background: table.hairline }} />
          ) : null}
          <View
            layout={{
              width: colWidth,
              minWidth: colWidth,
              flexGrow: colWidth,
              flexShrink: 0,
              paddingLeft: MOBILE_TABLE_LAYOUT.cellPaddingHorizontal,
              paddingRight: MOBILE_TABLE_LAYOUT.cellPaddingHorizontal,
              paddingTop: MOBILE_TABLE_LAYOUT.cellPaddingVertical,
              paddingBottom: MOBILE_TABLE_LAYOUT.cellPaddingVertical,
            }}
          >
            {content}
          </View>
        </Fragment>
      );
    });
  };

  return (
    <SurfaceFrame
      tokens={theme.surfaceTokens.tableSurface}
      cornerRadius={MOBILE_TABLE_LAYOUT.borderRadius}
      layout={TABLE_FRAME_LAYOUT}
    >
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentInsetAdjustmentBehavior="never"
        layout={TABLE_SCROLL_LAYOUT}
      >
        <ScrollViewContent layout={TABLE_CONTENT_LAYOUT}>
          <View
            layout={ROW_LAYOUT}
            style={headerBackground === undefined ? undefined : { background: headerBackground }}
          >
            {renderCells(parsed.headers, "h", true)}
          </View>
          {parsed.rows.length > 0 ? (
            <View layout={HORIZONTAL_RULE_LAYOUT} style={{ background: table.border }} />
          ) : null}
          {parsed.rows.map((row, rowIndex) => (
            <Fragment key={`r:${rowIndex}`}>
              {rowIndex > 0 ? (
                <View layout={HORIZONTAL_RULE_LAYOUT} style={{ background: table.hairline }} />
              ) : null}
              <View layout={ROW_LAYOUT}>{renderCells(row, `r:${rowIndex}`, false)}</View>
            </Fragment>
          ))}
        </ScrollViewContent>
      </ScrollView>
    </SurfaceFrame>
  );
}
