import { pullRequestRowBranch } from "@t3tools/client-runtime/pull-request-list";
import { memo } from "react";
import { Text, View } from "nitro-ui-renderer";

import { Icon } from "../../ui/Icon.tsx";
import { useDiffCountColors } from "../review/useDiffColors.ts";
import { useTheme } from "../../ui/theme.ts";
import { ForgeListRow } from "../forge/ForgeListRow.tsx";
import type { EnvironmentPullRequestListEntry } from "./pullRequestList.ts";
import {
  pullRequestHasConflict,
  pullRequestListChecks,
  pullRequestListReview,
  pullRequestStatus,
  toneColor,
} from "./pullRequestPresentation.ts";

export { PullRequestAvatar } from "../forge/ForgeListRow.tsx";

const DIFF_STATS_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  flexShrink: 0,
  marginLeft: 6,
};
const COLLAPSED_LAYOUT = { width: 0, height: 0 } as const;
const MARGIN_LEFT_8_LAYOUT = { marginLeft: 8 } as const;
const TRAILING_ROW_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  flexShrink: 0,
};
const ICON_BADGE_LAYOUT = { position: "absolute" as const, right: -4, bottom: -4 };
const ICON_BADGE_OVERLAY_LAYOUT = { position: "absolute" as const, top: 0, left: 0 };
const STACK_ROW_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 4,
  marginLeft: 6,
};

const countFormatter = new Intl.NumberFormat();
function formatCount(value: number): string {
  return value < 1000 && value > -1000 ? String(value) : countFormatter.format(value);
}

/** apps/mobile's compact diff stats: each side only when it changed something. */
const DiffStats = memo(function DiffStats(props: {
  readonly additions: number;
  readonly deletions: number;
}) {
  const diffColors = useDiffCountColors();
  const hasAdd = props.additions > 0;
  const hasDel = props.deletions > 0;
  return (
    <View layout={hasAdd || hasDel ? DIFF_STATS_LAYOUT : COLLAPSED_LAYOUT}>
      <Text fontSize={11} fontWeight="medium" color={diffColors.added}>
        {hasAdd ? `+${formatCount(props.additions)}` : ""}
      </Text>
      <Text
        fontSize={11}
        fontWeight="medium"
        color={diffColors.removed}
        layout={hasAdd && hasDel ? MARGIN_LEFT_8_LAYOUT : undefined}
      >
        {hasDel ? `−${formatCount(props.deletions)}` : ""}
      </Text>
    </View>
  );
});

/** apps/mobile's PullRequestListRow: status, repository line, title, then labels and status glyphs. */
export const PullRequestListRow = memo(function PullRequestListRow(props: {
  readonly entry: EnvironmentPullRequestListEntry;
  readonly showRepository: boolean;
  readonly selected?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const { entry } = props;
  const status = pullRequestStatus(entry);
  const checks = pullRequestListChecks(entry.checksState);
  const review = pullRequestListReview(entry);
  const diff = entry.additions > 0 || entry.deletions > 0;
  const isPrivate = entry.visibility === "private";
  return (
    <ForgeListRow
      icon={status.icon}
      iconColor={toneColor(theme, status.tone)}
      iconBadge={
        pullRequestHasConflict(entry) ? (
          <View layout={ICON_BADGE_LAYOUT}>
            <Icon name="exclamationmark.triangle.fill" size={15} color={theme.screen} />
            <View layout={ICON_BADGE_OVERLAY_LAYOUT}>
              <Icon name="exclamationmark.triangle" size={15} color={theme.danger} />
            </View>
          </View>
        ) : undefined
      }
      author={entry.author}
      scope={props.showRepository ? entry.repository : null}
      number={`#${entry.number}`}
      branch={pullRequestRowBranch(entry)}
      meta={
        <>
          <Icon
            name={isPrivate ? "lock.fill" : ""}
            size={isPrivate ? 11 : 0}
            marginLeft={isPrivate ? 6 : 0}
            color={theme.secondary}
          />
          {entry.stack ? (
            <View layout={STACK_ROW_LAYOUT}>
              <Icon name="square.3.layers.3d" size={12} color={theme.secondary} />
              <Text fontSize={11} color={theme.secondary}>
                {`${entry.stack.position}/${entry.stack.size}`}
              </Text>
            </View>
          ) : null}
        </>
      }
      updatedAt={entry.updatedAt}
      title={entry.title}
      labels={entry.labels}
      reserveFooter
      hasTrailing={Boolean(checks || review || diff)}
      trailing={
        <View layout={TRAILING_ROW_LAYOUT}>
          <Icon
            name={checks ? checks.icon : ""}
            size={checks ? 13 : 0}
            marginLeft={checks ? 6 : 0}
            color={checks ? toneColor(theme, checks.tone) : theme.iconMuted}
          />
          <Icon
            name={review ? review.icon : ""}
            size={review ? 13 : 0}
            marginLeft={review ? 6 : 0}
            color={
              review
                ? review.tone === "muted"
                  ? theme.iconMuted
                  : toneColor(theme, review.tone)
                : theme.iconMuted
            }
          />
          <DiffStats additions={entry.additions} deletions={entry.deletions} />
        </View>
      }
      selected={props.selected}
      onPress={props.onPress}
    />
  );
});
