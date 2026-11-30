import { Text, View } from "react-nitro-renderer";

import { Icon } from "../../ui/Icon.tsx";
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

/** apps/mobile's compact diff stats: each side only when it changed something. */
function DiffStats(props: { readonly additions: number; readonly deletions: number }) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
      {props.additions > 0 ? (
        <Text fontSize={11} fontWeight="medium" color={theme.done}>
          {`+${props.additions.toLocaleString()}`}
        </Text>
      ) : null}
      {props.deletions > 0 ? (
        <Text fontSize={11} fontWeight="medium" color={theme.danger}>
          {`−${props.deletions.toLocaleString()}`}
        </Text>
      ) : null}
    </View>
  );
}

/** apps/mobile's PullRequestListRow: status, repository line, title, then labels and status glyphs. */
export function PullRequestListRow(props: {
  readonly entry: EnvironmentPullRequestListEntry;
  readonly nowMs: number;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const { entry } = props;
  const status = pullRequestStatus(entry);
  const checks = pullRequestListChecks(entry.checksState);
  const review = pullRequestListReview(entry);
  const diff = entry.additions > 0 || entry.deletions > 0;
  return (
    <ForgeListRow
      icon={status.icon}
      iconColor={toneColor(theme, status.tone)}
      iconBadge={
        pullRequestHasConflict(entry) ? (
          <View layout={{ position: "absolute", right: -4, bottom: -4 }}>
            <Icon name="exclamationmark.triangle.fill" size={15} color={theme.screen} />
            <View layout={{ position: "absolute", top: 0, left: 0 }}>
              <Icon name="exclamationmark.triangle" size={15} color={theme.danger} />
            </View>
          </View>
        ) : undefined
      }
      author={entry.author}
      scope={entry.repository}
      number={`#${entry.number}`}
      meta={
        entry.visibility === "private" || entry.stack ? (
          <>
            {entry.visibility === "private" ? (
              <Icon name="lock.fill" size={11} color={theme.secondary} />
            ) : null}
            {entry.stack ? (
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <Icon name="square.3.layers.3d" size={12} color={theme.secondary} />
                <Text fontSize={11} color={theme.secondary}>
                  {`${entry.stack.position}/${entry.stack.size}`}
                </Text>
              </View>
            ) : null}
          </>
        ) : undefined
      }
      updatedAt={entry.updatedAt}
      nowMs={props.nowMs}
      title={entry.title}
      labels={entry.labels}
      trailing={
        checks || review || diff ? (
          <>
            {checks ? (
              <Icon name={checks.icon} size={13} color={toneColor(theme, checks.tone)} />
            ) : null}
            {review ? (
              <Icon
                name={review.icon}
                size={13}
                color={review.tone === "muted" ? theme.iconMuted : toneColor(theme, review.tone)}
              />
            ) : null}
            {diff ? <DiffStats additions={entry.additions} deletions={entry.deletions} /> : null}
          </>
        ) : undefined
      }
      onPress={props.onPress}
    />
  );
}
