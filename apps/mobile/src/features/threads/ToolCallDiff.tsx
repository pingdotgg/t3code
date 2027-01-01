import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import { recordedToolDiff } from "@t3tools/client-runtime/work-log/tool-call-diff";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";
import { ScrollView, useWindowDimensions, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { resolveNativeReviewDiffView } from "../diffs/nativeReviewDiffSurface";
import { useDiffColorOverrides } from "../diffs/useDiffColorOverrides";
import {
  getCachedNativeReviewDiffData,
  NATIVE_REVIEW_DIFF_CONTENT_WIDTH,
} from "../review/nativeReviewDiffAdapter";
import { buildReviewParsedDiff } from "../review/reviewModel";
import { useNativeReviewDiffBridge } from "../review/useNativeReviewDiffBridge";
import { useAppearanceCodeSurface } from "../settings/appearance/useAppearanceCodeSurface";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

type FileChange = Extract<OrchestrationV2TurnItem, { type: "file_change" }>;
const EMPTY_IDS: readonly string[] = [];

export function ToolChangeCount({ item }: { readonly item: FileChange }) {
  const colors = useDiffColorOverrides();
  if (item.additions === undefined && item.deletions === undefined) return null;
  return (
    <View className="flex-row gap-1 pr-1">
      <Text
        className="text-xs tabular-nums text-adaptive-emerald-600-400"
        style={colors && { color: colors.addText }}
      >
        +{formatDiffCount(item.additions ?? 0)}
      </Text>
      <Text
        className="text-xs tabular-nums text-danger-foreground"
        style={colors && { color: colors.deleteText }}
      >
        −{formatDiffCount(item.deletions ?? 0)}
      </Text>
    </View>
  );
}

export function ToolCallDiff({
  item,
  workspaceRoot,
}: {
  readonly item: FileChange;
  readonly workspaceRoot?: string | null | undefined;
}) {
  const { patch, truncated } = recordedToolDiff(item, workspaceRoot ?? undefined);
  const key = `${item.id}:${turnItemDetailRevision(item)}`;
  return patch ? <ToolPatch key={key} sectionId={key} patch={patch} truncated={truncated} /> : null;
}

function ToolPatch({
  sectionId,
  patch,
  truncated,
}: {
  readonly sectionId: string;
  readonly patch: string;
  readonly truncated: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const resolve = useMessages();
  const { height } = useWindowDimensions();
  const { nativeReviewDiffStyle } = useAppearanceCodeSurface();
  const { themeAppearance } = useAppearancePreferences();
  const [NativeDiff] = useState(() => resolveNativeReviewDiffView());
  const [collapsed, setCollapsed] = useState(EMPTY_IDS);
  const [viewed, setViewed] = useState(EMPTY_IDS);
  const data = useMemo(() => {
    const parsedDiff = buildReviewParsedDiff(patch, sectionId, resolve);
    const result = getCachedNativeReviewDiffData({ parsedDiff, locale, resolve });
    // The disclosure already identifies a single file.
    return result.files.length === 1
      ? { ...result, rows: result.rows.filter((row) => row.kind !== "file") }
      : result;
  }, [patch, sectionId, locale, resolve]);
  const bridge = useNativeReviewDiffBridge({
    threadKey: null,
    sectionId,
    diff: patch,
    data,
    collapsedFileIds: collapsed,
    viewedFileIds: viewed,
    selectedRowIds: EMPTY_IDS,
    canHighlight: !!NativeDiff,
  });
  return (
    <View className="my-1 overflow-hidden rounded-lg border border-border-subtle">
      {NativeDiff && data.rows.length > 0 ? (
        <NativeDiff
          scrollEnabled
          style={{
            height: Math.min(
              Math.max(132, data.rows.length * nativeReviewDiffStyle.rowHeight + 40),
              height * 0.5,
            ),
          }}
          appearanceScheme={themeAppearance}
          rowHeight={nativeReviewDiffStyle.rowHeight}
          contentWidth={NATIVE_REVIEW_DIFF_CONTENT_WIDTH}
          rowsJson={bridge.rowsJson}
          themeJson={bridge.themeJson}
          styleJson={JSON.stringify({ ...nativeReviewDiffStyle, wordWrap: true })}
          tokensPatchJson={bridge.tokensPatchJson}
          tokensResetKey={bridge.tokensResetKey}
          collapsedFileIdsJson={bridge.collapsedFileIdsJson}
          viewedFileIdsJson={bridge.viewedFileIdsJson}
          onToggleFile={({ nativeEvent: { fileId } }) => {
            if (fileId) setCollapsed((ids) => toggle(ids, fileId));
          }}
          onToggleViewedFile={({ nativeEvent: { fileId } }) => {
            if (fileId) setViewed((ids) => toggle(ids, fileId));
          }}
          onDebug={bridge.onDebug}
        />
      ) : (
        <ScrollView nestedScrollEnabled className="max-h-72">
          <Text selectable className="p-2 font-mono text-xs leading-normal text-foreground">
            {patch}
          </Text>
        </ScrollView>
      )}
      {truncated ? (
        <Text className="px-2 py-1 text-xs text-foreground-muted">{gt`Output truncated`}</Text>
      ) : null}
    </View>
  );
}

function toggle(ids: readonly string[], id: string) {
  return ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id];
}
