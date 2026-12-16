import { Platform } from "nitro-ui-core";
import { createContext, useMemo } from "react";

import { DEFAULT_BASE_FONT_SIZE, DEFAULT_BODY_LINE_HEIGHT } from "../../state/preferences.logic.ts";
import { textRoleSize } from "../../ui/typography.ts";

/** apps/mobile's thread row metrics (body 16/23, label 13/17, a 20 pt project icon) at `baseFontSize`. */
function threadRowMetrics(baseFontSize: number) {
  const body = textRoleSize("body", baseFontSize);
  const scale = body / DEFAULT_BASE_FONT_SIZE;
  const titleLineHeight = Math.round(DEFAULT_BODY_LINE_HEIGHT * scale);
  const label = textRoleSize("label", baseFontSize);
  const metadataLineHeight = Math.round(17 * scale);
  const projectIconSize = body * 1.25;
  const titleInset = projectIconSize + 8;
  // UIKit puts a tall line's extra leading above its text and apps/mobile splits it, so the title
  // drew lower than there. The margins cancel, so the row keeps its height.
  const offset = Platform.OS === "ios" ? 2 * scale : 0;
  const titleText = { marginTop: -offset, marginBottom: offset };
  const titleLine = { minHeight: titleLineHeight, justifyContent: "center" } as const;
  const trailing = { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 } as const;
  const metadata = { flexDirection: "row", alignItems: "center", marginTop: 4 } as const;

  // One object per line shape, so a re-rendered row hands the native view the layout it already has.
  const firstTitle = {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    // A kept line holds its height even when it has nothing to show.
    minHeight: titleLineHeight,
  } as const;
  const nextTitle = { ...firstTitle, marginTop: 4 };
  const firstMetadata = {
    ...firstTitle,
    alignItems: "center",
    minHeight: metadataLineHeight,
  } as const;
  const nextMetadata = { ...firstMetadata, marginTop: 4 };
  const insetMetadata = { ...nextMetadata, paddingLeft: titleInset };

  return {
    body: { fontSize: body, lineHeight: titleLineHeight },
    labelLine: { fontSize: label, lineHeight: metadataLineHeight },
    label: { fontSize: label },
    caption: { fontSize: textRoleSize("caption", baseFontSize) },
    footnote: { fontSize: textRoleSize("footnote", baseFontSize) },
    lineLayout(isTitle: boolean, first: boolean, inset: boolean) {
      if (isTitle) return first ? firstTitle : nextTitle;
      return first ? firstMetadata : inset ? insetMetadata : nextMetadata;
    },
    projectIconSize,
    machineIconSize: label,
    titleInset,
    titleText,
    cardTitle: { flex: 1, minWidth: 48, ...titleText },
    highlightedTitle: { flexDirection: "row", overflow: "hidden", flexShrink: 1, ...titleText },
    titleLine,
    titleLineShrink: { ...titleLine, flexShrink: 1 },
    titleLineFixed: { ...titleLine, flexShrink: 0 },
    // apps/mobile's label line sits 1 pt above the title line's center.
    titleTrailing: { ...trailing, minHeight: titleLineHeight, paddingBottom: 2 },
    metadataTrailing: { ...trailing, minHeight: metadataLineHeight },
    metadata,
    metadataInset: { ...metadata, paddingLeft: titleInset },
    searchInset: { marginTop: 4, paddingLeft: titleInset },
    groupContent: { paddingLeft: titleInset },
    groupChevron: { width: projectIconSize, alignItems: "flex-start" },
    selectionIconCheckbox: {
      width: projectIconSize,
      height: projectIconSize,
      borderWidth: 2,
      alignItems: "center",
      justifyContent: "center",
    },
  } as const;
}

export type ThreadRowMetrics = ReturnType<typeof threadRowMetrics>;

export const ThreadRowMetricsContext = createContext(threadRowMetrics(DEFAULT_BASE_FONT_SIZE));

export function useThreadRowMetrics(baseFontSize: number) {
  return useMemo(() => threadRowMetrics(baseFontSize), [baseFontSize]);
}
