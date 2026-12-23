/* oxlint-disable react/no-array-index-key -- Parsed table rows, cells, and inline AST nodes have stable positions and may repeat values. */
import { remarkKeepWindowsProsePaths } from "@t3tools/shared/markdownWindowsPaths";
import {
  MOBILE_TABLE_LAYOUT,
  estimateMarkdownTableColumnWidths,
  parseMarkdownTable,
  type ParsedMarkdownTable,
} from "@t3tools/shared/mobileSurfaceStyle";
import { useGT } from "gt-react-native";
import type { PhrasingContent, RootContent, Table } from "mdast";
import { useMemo, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { Menu } from "../components/ui/Menu";
import { SurfaceFrame } from "../components/ui/SurfaceFrame";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import { isUserBubbleMarkdownStyle } from "./CodeBlockFrame";
import type { NativeMarkdownTextStyle } from "./SelectableMarkdownText.types";

const tableParser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);
const CELL_BREAK_HTML = /^<br\s*\/?>$/i;

interface ParsedTableCellsAst {
  readonly headerCells: ReadonlyArray<ReadonlyArray<PhrasingContent>>;
  readonly bodyRows: ReadonlyArray<ReadonlyArray<ReadonlyArray<PhrasingContent>>>;
  readonly definitions: ReadonlyMap<string, string>;
}

interface InlineRenderContext {
  readonly textStyle: NativeMarkdownTextStyle;
  readonly inlineCodeFontSize: number;
  readonly definitions: ReadonlyMap<string, string>;
  readonly onLinkPress?: ((url: string) => void) | undefined;
  readonly inLink: boolean;
}

function extractPhrasingFromBlocks(
  blocks: ReadonlyArray<RootContent>,
  definitions: Map<string, string>,
): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  const appendGroup = (items: ReadonlyArray<PhrasingContent>) => {
    if (items.length === 0) return;
    if (out.length > 0) out.push({ type: "break" });
    for (const item of items) out.push(item);
  };
  const visit = (node: RootContent) => {
    switch (node.type) {
      case "definition": {
        const id = node.identifier.toLowerCase();
        if (!definitions.has(id)) definitions.set(id, node.url);
        return;
      }
      case "paragraph":
      case "heading":
        appendGroup(node.children);
        return;
      case "blockquote":
        for (const child of node.children) visit(child);
        return;
      case "list":
        for (const item of node.children) {
          for (const child of item.children) visit(child);
        }
        return;
      case "code":
        appendGroup([{ type: "inlineCode", value: node.value }]);
        return;
      case "thematicBreak":
        appendGroup([{ type: "text", value: "---" }]);
        return;
      case "html":
        appendGroup([{ type: "html", value: node.value }]);
        return;
      default:
        return;
    }
  };
  for (const block of blocks) visit(block);
  return out;
}

function parseCellFallback(
  cell: string,
  refDefs: string,
  definitions: Map<string, string>,
): ReadonlyArray<PhrasingContent> {
  if (cell.length === 0) return [];
  const source = refDefs.length > 0 && cell.includes("[") ? `${cell}\n\n${refDefs}` : cell;
  return extractPhrasingFromBlocks(tableParser.parse(source).children, definitions);
}

function parseTableCellsAst(markdown: string, parsed: ParsedMarkdownTable): ParsedTableCellsAst {
  const root = tableParser.parse(markdown);
  const definitions = new Map<string, string>();
  for (const node of root.children) {
    if (node.type === "definition") {
      const id = node.identifier.toLowerCase();
      if (!definitions.has(id)) definitions.set(id, node.url);
    }
  }

  // Parsing the whole GFM table once keeps literal `#`, `-`, and `>` cells inline and avoids per-cell parser runs.
  const tableNode = root.children.find((node): node is Table => node.type === "table");
  const headerRow = tableNode?.children[0];
  if (
    tableNode &&
    headerRow &&
    tableNode.children.length === parsed.rows.length + 1 &&
    headerRow.children.length === parsed.headers.length
  ) {
    const headerCells = headerRow.children.map((cell) => cell.children);
    const bodyRows = tableNode.children
      .slice(1)
      .map((row) =>
        parsed.headers.map((_, columnIndex) => row.children[columnIndex]?.children ?? []),
      );
    return { headerCells, bodyRows, definitions };
  }

  const headerCells = parsed.headers.map((cell) =>
    parseCellFallback(cell, parsed.refDefs, definitions),
  );
  const bodyRows = parsed.rows.map((row) =>
    parsed.headers.map((_, columnIndex) =>
      parseCellFallback(row[columnIndex] ?? "", parsed.refDefs, definitions),
    ),
  );
  return { headerCells, bodyRows, definitions };
}

function renderInlineNodes(
  nodes: ReadonlyArray<PhrasingContent>,
  ctx: InlineRenderContext,
): ReactNode {
  return nodes.map((node, index) => {
    switch (node.type) {
      case "text":
        return node.value;
      case "break":
        return "\n";
      case "strong":
        return (
          <Text
            key={index}
            style={{
              fontFamily: ctx.textStyle.boldFontFamily,
              fontWeight: "bold",
              ...(ctx.inLink ? undefined : { color: ctx.textStyle.strongColor }),
            }}
          >
            {renderInlineNodes(node.children, ctx)}
          </Text>
        );
      case "emphasis":
        return (
          <Text key={index} style={styles.italic}>
            {renderInlineNodes(node.children, ctx)}
          </Text>
        );
      case "delete":
        return (
          <Text key={index} style={styles.strikethrough}>
            {renderInlineNodes(node.children, ctx)}
          </Text>
        );
      case "inlineCode":
        return (
          <Text
            key={index}
            style={{
              fontFamily: ctx.textStyle.monoFontFamily,
              fontSize: ctx.inlineCodeFontSize,
              ...(ctx.inLink ? undefined : { color: ctx.textStyle.inlineCodeColor }),
            }}
          >
            {node.value}
          </Text>
        );
      case "link": {
        const { onLinkPress } = ctx;
        return (
          <Text
            key={index}
            style={{ color: ctx.textStyle.linkColor }}
            onPress={onLinkPress ? () => onLinkPress(node.url) : undefined}
          >
            {renderInlineNodes(node.children, { ...ctx, inLink: true })}
          </Text>
        );
      }
      case "linkReference": {
        const { onLinkPress } = ctx;
        const url = ctx.definitions.get(node.identifier.toLowerCase());
        if (url !== undefined) {
          return (
            <Text
              key={index}
              style={{ color: ctx.textStyle.linkColor }}
              onPress={onLinkPress ? () => onLinkPress(url) : undefined}
            >
              {renderInlineNodes(node.children, { ...ctx, inLink: true })}
            </Text>
          );
        }
        return <Text key={index}>{renderInlineNodes(node.children, ctx)}</Text>;
      }
      case "html":
        return CELL_BREAK_HTML.test(node.value.trim()) ? "\n" : "";
      case "image":
      case "imageReference":
        return node.alt ?? "";
      case "footnoteReference":
        return `[${node.label ?? node.identifier}]`;
      default:
        return "";
    }
  });
}

export function MarkdownTableView(props: {
  readonly markdown: string;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly onLinkPress?: ((url: string) => void) | undefined;
  readonly fallback: () => ReactNode;
}) {
  const { markdown, textStyle, onLinkPress } = props;
  const gt = useGT();
  const { fontFamilies, surfaceTokens, themeVariables } = useAppearancePreferences();
  const { table } = surfaceTokens;
  const tableSurface = isUserBubbleMarkdownStyle(textStyle, themeVariables, surfaceTokens)
    ? surfaceTokens.bubbleWellSurface
    : surfaceTokens.tableSurface;
  const mediumFontFamily = fontFamilies?.medium ?? textStyle.fontFamily;
  const tableFontSize = Math.max(12, Math.round(textStyle.fontSize * 0.93));
  const tableLineHeight = Math.round(textStyle.lineHeight * 0.93);
  const inlineCodeFontSize = Math.round(tableFontSize * 0.92);

  const parsed = useMemo(() => parseMarkdownTable(markdown), [markdown]);
  const tableAst = useMemo(
    () => (parsed ? parseTableCellsAst(markdown, parsed) : null),
    [markdown, parsed],
  );
  const colWidths = useMemo(
    () =>
      parsed
        ? estimateMarkdownTableColumnWidths(parsed, {
            fontSize: tableFontSize,
            cellPaddingHorizontal: MOBILE_TABLE_LAYOUT.cellPaddingHorizontal,
          })
        : null,
    [parsed, tableFontSize],
  );
  const menuActions = useMemo(
    () => [{ id: "copy-markdown", title: gt`Copy as Markdown`, image: "doc.text" }],
    [gt],
  );

  if (!parsed || !tableAst || !colWidths) {
    return (
      <SurfaceFrame
        tokens={tableSurface}
        borderRadius={MOBILE_TABLE_LAYOUT.borderRadius}
        style={styles.frame}
      >
        {props.fallback()}
      </SurfaceFrame>
    );
  }

  const inlineContext: InlineRenderContext = {
    textStyle,
    inlineCodeFontSize,
    definitions: tableAst.definitions,
    onLinkPress,
    inLink: false,
  };
  const headerTextStyle = {
    fontFamily: table.headerBold ? textStyle.boldFontFamily : mediumFontFamily,
    fontWeight: table.headerBold ? ("600" as const) : ("500" as const),
    color: table.headerBold ? textStyle.strongColor : textStyle.color,
    fontSize: tableFontSize,
    lineHeight: tableLineHeight,
    fontVariant: ["tabular-nums" as const],
  };
  const bodyTextStyle = {
    fontFamily: textStyle.fontFamily,
    color: textStyle.color,
    fontSize: tableFontSize,
    lineHeight: tableLineHeight,
    fontVariant: ["tabular-nums" as const],
  };
  const columnCount = parsed.headers.length;

  return (
    <SurfaceFrame
      tokens={tableSurface}
      borderRadius={MOBILE_TABLE_LAYOUT.borderRadius}
      style={styles.frame}
    >
      <ScrollView
        horizontal
        bounces={false}
        keyboardShouldPersistTaps="always"
        showsHorizontalScrollIndicator
        contentContainerStyle={styles.scrollContent}
      >
        {/* Inside the scroller so iOS keeps horizontal panning active while long-press opens the menu. */}
        <Menu
          shouldOpenOnLongPress
          actions={menuActions}
          style={styles.menu}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "copy-markdown") {
              copyTextWithHaptic(markdown);
            }
          }}
        >
          <Pressable style={styles.tableBody}>
            <View
              style={[
                styles.row,
                table.headerOverlay === "transparent"
                  ? undefined
                  : { backgroundColor: table.headerOverlay },
                parsed.rows.length > 0
                  ? {
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: table.border,
                    }
                  : undefined,
              ]}
            >
              {parsed.headers.map((_, columnIndex) => {
                const colWidth = colWidths[columnIndex] ?? 64;
                const alignment = parsed.alignments[columnIndex] ?? null;
                const nodes = tableAst.headerCells[columnIndex] ?? [];
                return (
                  <View
                    key={columnIndex}
                    style={[
                      {
                        minWidth: colWidth,
                        flexBasis: colWidth,
                        flexGrow: colWidth,
                        flexShrink: 0,
                        paddingHorizontal: MOBILE_TABLE_LAYOUT.cellPaddingHorizontal,
                        paddingVertical: MOBILE_TABLE_LAYOUT.cellPaddingVertical,
                      },
                      table.columnRules && columnIndex < columnCount - 1
                        ? {
                            borderEndWidth: StyleSheet.hairlineWidth,
                            borderEndColor: table.hairline,
                          }
                        : undefined,
                    ]}
                  >
                    <Text selectable style={[headerTextStyle, { textAlign: alignment ?? "auto" }]}>
                      {nodes.length > 0 ? renderInlineNodes(nodes, inlineContext) : ""}
                    </Text>
                  </View>
                );
              })}
            </View>
            {parsed.rows.map((row, rowIndex) => (
              <View
                key={rowIndex}
                style={[
                  styles.row,
                  rowIndex < parsed.rows.length - 1
                    ? {
                        borderBottomWidth: StyleSheet.hairlineWidth,
                        borderBottomColor: table.hairline,
                      }
                    : undefined,
                ]}
              >
                {row.map((_, columnIndex) => {
                  const colWidth = colWidths[columnIndex] ?? 64;
                  const alignment = parsed.alignments[columnIndex] ?? null;
                  const nodes = tableAst.bodyRows[rowIndex]?.[columnIndex] ?? [];
                  return (
                    <View
                      key={columnIndex}
                      style={[
                        {
                          minWidth: colWidth,
                          flexBasis: colWidth,
                          flexGrow: colWidth,
                          flexShrink: 0,
                          paddingHorizontal: MOBILE_TABLE_LAYOUT.cellPaddingHorizontal,
                          paddingVertical: MOBILE_TABLE_LAYOUT.cellPaddingVertical,
                        },
                        table.columnRules && columnIndex < columnCount - 1
                          ? {
                              borderEndWidth: StyleSheet.hairlineWidth,
                              borderEndColor: table.hairline,
                            }
                          : undefined,
                      ]}
                    >
                      <Text selectable style={[bodyTextStyle, { textAlign: alignment ?? "auto" }]}>
                        {nodes.length > 0 ? renderInlineNodes(nodes, inlineContext) : ""}
                      </Text>
                    </View>
                  );
                })}
              </View>
            ))}
          </Pressable>
        </Menu>
      </ScrollView>
    </SurfaceFrame>
  );
}

const styles = StyleSheet.create({
  frame: { marginTop: 4, marginBottom: 12 },
  scrollContent: { minWidth: "100%", flexGrow: 1 },
  menu: { flexGrow: 1 },
  tableBody: { flex: 1 },
  row: { flexDirection: "row" },
  italic: { fontStyle: "italic" },
  strikethrough: { textDecorationLine: "line-through" },
});
