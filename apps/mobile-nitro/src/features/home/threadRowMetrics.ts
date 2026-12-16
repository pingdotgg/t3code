import { Atom } from "effect/reactivity";
import { Platform } from "nitro-ui-core";
import { createContext, useMemo } from "react";

import { DEFAULT_BASE_FONT_SIZE, DEFAULT_BODY_LINE_HEIGHT } from "../../state/preferences.logic.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { textRoleSize, type TextRole } from "../../ui/typography.ts";

// As in apps/mobile, round each role in app points. Only layout needs the additional
// system multiplier here, since Text scales its own font and line height.
function threadRowMetrics(baseFontSize: number, fontScale = 1) {
  const scale = textRoleSize("body", baseFontSize) / DEFAULT_BASE_FONT_SIZE;
  const role = (name: TextRole, lineHeight: number) => ({
    fontSize: textRoleSize(name, baseFontSize),
    lineHeight: Math.round(lineHeight * scale),
  });
  const body = role("body", DEFAULT_BODY_LINE_HEIGHT);
  const label = role("label", 17);
  const footnote = role("footnote", 19);
  const titleLineHeight = body.lineHeight * fontScale;
  const metadataLineHeight = label.lineHeight * fontScale;
  const projectIconSize = body.fontSize * 1.25 * fontScale;
  const titleInset = projectIconSize + 8;
  // UIKit puts the extra leading above the title. Split it without changing the row height.
  const offset = Platform.OS === "ios" ? 2 * scale * fontScale : 0;
  const titleText = { marginTop: -offset, marginBottom: offset };
  const titleLine = { minHeight: titleLineHeight, justifyContent: "center" } as const;
  const trailing = { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 } as const;
  const metadata = {
    flexDirection: "row",
    alignItems: "center",
    marginTop: 4,
    minHeight: metadataLineHeight,
  } as const;

  const firstTitle = {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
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
    body,
    label,
    footnote,
    lineLayout(isTitle: boolean, first: boolean, inset: boolean) {
      if (isTitle) return first ? firstTitle : nextTitle;
      return first ? firstMetadata : inset ? insetMetadata : nextMetadata;
    },
    projectIconSize,
    machineIconSize: label.fontSize * fontScale,
    titleInset,
    titleText,
    cardTitle: { flex: 1, minWidth: 48, ...titleText },
    highlightedTitle: { flexDirection: "row", overflow: "hidden", flexShrink: 1, ...titleText },
    titleLine,
    titleLineShrink: { ...titleLine, flexShrink: 1 },
    titleLineFixed: { ...titleLine, flexShrink: 0 },
    titleTrailing: { ...trailing, minHeight: titleLineHeight, paddingBottom: 2 },
    metadataTrailing: { ...trailing, minHeight: metadataLineHeight },
    metadata,
    metadataInset: { ...metadata, paddingLeft: titleInset },
    searchInset: { marginTop: 4, paddingLeft: titleInset },
    groupContent: { paddingLeft: titleInset },
    groupChevron: { width: projectIconSize, alignItems: "flex-start" },
  } as const;
}

export type ThreadRowMetrics = ReturnType<typeof threadRowMetrics>;

export const ThreadRowMetricsContext = createContext(threadRowMetrics(DEFAULT_BASE_FONT_SIZE));

const standaloneMetricsAtom = Atom.map(preferencesAtom, ({ baseFontSize }) =>
  threadRowMetrics(baseFontSize),
);

export function readThreadRowMetrics() {
  return appAtomRegistry.get(standaloneMetricsAtom);
}

export function useThreadRowMetrics(baseFontSize: number) {
  return useMemo(() => threadRowMetrics(baseFontSize), [baseFontSize]);
}
