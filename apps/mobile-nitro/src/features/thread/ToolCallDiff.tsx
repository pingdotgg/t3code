import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import { recordedToolDiff } from "@t3tools/client-runtime/work-log/tool-call-diff";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { Text, View } from "nitro-ui-renderer";
import { useMemo, useState } from "react";
import { msg } from "gt-i18n";
import { useLocale, useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";
import {
  getCachedNativeReviewDiffData,
  NATIVE_REVIEW_DIFF_ROW_HEIGHT,
} from "../review/nativeReviewDiffAdapter.ts";
import { ReviewDiffView } from "../review/ReviewDiffView.tsx";
import { getCachedReviewParsedDiff } from "../review/reviewModel.ts";
import { useDiffCountColors } from "../review/useDiffColors.ts";
import { useScreenSize } from "./embedWidth.ts";

type FileChange = Extract<OrchestrationV2TurnItem, { type: "file_change" }>;
const EMPTY_IDS: readonly string[] = [];

export function ToolChangeCount({ item }: { readonly item: FileChange }) {
  const colors = useDiffCountColors();
  if (item.additions === undefined && item.deletions === undefined) return null;
  return (
    <View layout={{ flexDirection: "row", gap: 4 }}>
      <Text fontSize={12} color={colors.added}>
        +{formatDiffCount(item.additions ?? 0)}
      </Text>
      <Text fontSize={12} color={colors.removed}>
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
  readonly workspaceRoot: string | null;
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
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const { height } = useScreenSize();
  const [collapsed, setCollapsed] = useState(EMPTY_IDS);
  const [viewed, setViewed] = useState(EMPTY_IDS);
  const data = useMemo(() => {
    const parsedDiff = getCachedReviewParsedDiff(patch, sectionId, m, locale);
    const result = getCachedNativeReviewDiffData({ parsedDiff, locale, resolve: m });
    return result.files.length === 1
      ? { ...result, rows: result.rows.filter((row) => row.kind !== "file") }
      : result;
  }, [patch, sectionId, m, locale]);
  return (
    <>
      {data.rows.length === 0 ? (
        <Text fontSize={12} lineHeight={17} color={theme.foreground}>
          {patch}
        </Text>
      ) : (
        <View
          layout={{
            height: Math.min(
              Math.max(132, data.rows.length * NATIVE_REVIEW_DIFF_ROW_HEIGHT + 40),
              height * 0.5,
            ),
            overflow: "hidden",
            borderWidth: 1,
          }}
          style={{ borderColor: theme.borderSubtle, cornerRadius: 10 }}
        >
          <ReviewDiffView
            inline
            data={data}
            contentResetKey={sectionId}
            wordWrap
            collapsedFileIds={collapsed}
            viewedFileIds={viewed}
            onToggleFile={(id) => setCollapsed((ids) => toggle(ids, id))}
            onToggleViewedFile={(id) => setViewed((ids) => toggle(ids, id))}
          />
        </View>
      )}
      {truncated ? (
        <Text fontSize={12} color={theme.muted}>
          {m(msg("Output truncated"))}
        </Text>
      ) : null}
    </>
  );
}

function toggle(ids: readonly string[], id: string) {
  return ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id];
}
