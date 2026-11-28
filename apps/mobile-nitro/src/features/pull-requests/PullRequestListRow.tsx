import { pullRequestLabelColor } from "@t3tools/client-runtime/pull-request-list";
import type { PullRequestActor } from "@t3tools/contracts";
import { Text, View } from "react-nitro-renderer";

import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { relativeTime } from "../home/threadRowStatus.ts";
import type { EnvironmentPullRequestListEntry } from "./pullRequestList.ts";
import {
  pullRequestHasConflict,
  pullRequestListChecks,
  pullRequestListReview,
  pullRequestStatus,
  toneColor,
} from "./pullRequestPresentation.ts";

/** An author's avatar, or their initial on a grouped-card disc when the host sends none. */
export function PullRequestAvatar(props: {
  readonly actor: PullRequestActor | null;
  readonly size: number;
}) {
  const theme = useTheme();
  if (props.actor?.avatarUrl) return <RemoteImage url={props.actor.avatarUrl} size={props.size} />;
  return (
    <View
      layout={{
        width: props.size,
        height: props.size,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{ background: theme.groupedCard, cornerRadius: props.size / 2 }}
    >
      <Text fontSize={props.size * 0.45} fontWeight="medium" color={theme.secondary}>
        {props.actor ? ([...props.actor.login][0]?.toUpperCase() ?? "?") : "?"}
      </Text>
    </View>
  );
}

/** A label as list rows show it: small, tinted by its color, truncating. */
function ListRowLabel(props: { readonly label: { name: string; color: string | null } }) {
  const theme = useTheme();
  const color = pullRequestLabelColor(props.label.color);
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 1,
        maxWidth: 160,
        gap: 4,
        paddingLeft: 6,
        paddingRight: 6,
        paddingTop: 2,
        paddingBottom: 2,
      }}
      style={{ background: color ? `${color}20` : theme.subtle, cornerRadius: 6 }}
    >
      {color ? (
        <View layout={{ width: 5, height: 5 }} style={{ background: color, cornerRadius: 3 }} />
      ) : null}
      <Text
        fontSize={11}
        fontWeight="medium"
        color={theme.secondary}
        numberOfLines={1}
        layout={{ flexShrink: 1 }}
      >
        {props.label.name}
      </Text>
    </View>
  );
}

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
  return (
    <Pressable
      onPress={props.onPress}
      layout={{ flexDirection: "row", gap: 12, paddingLeft: 16, paddingRight: 16 }}
      style={{ background: theme.screen }}
    >
      <View layout={{ paddingTop: 10, alignSelf: "flex-start" }}>
        <Icon name={status.icon} size={20} color={toneColor(theme, status.tone)} />
        {pullRequestHasConflict(entry) ? (
          <View layout={{ position: "absolute", right: -4, bottom: -4 }}>
            <Icon name="exclamationmark.triangle.fill" size={15} color={theme.screen} />
            <View layout={{ position: "absolute", top: 0, left: 0 }}>
              <Icon name="exclamationmark.triangle" size={15} color={theme.danger} />
            </View>
          </View>
        ) : null}
      </View>
      <View layout={{ flex: 1, gap: 4, paddingTop: 10, paddingBottom: 10 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <PullRequestAvatar actor={entry.author} size={16} />
          <View layout={{ flex: 1, flexDirection: "row", gap: 4 }}>
            <Text
              fontSize={12}
              color={theme.secondary}
              numberOfLines={1}
              layout={{ flexShrink: 1 }}
            >
              {entry.repository}
            </Text>
            <Text fontSize={12} color={theme.tertiary}>
              {`#${entry.number}`}
            </Text>
          </View>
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
          <Text fontSize={11} color={theme.tertiary}>
            {relativeTime(entry.updatedAt, props.nowMs)}
          </Text>
        </View>
        <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
          {entry.title}
        </Text>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 4 }}>
            {entry.labels.slice(0, 2).map((label) => (
              <ListRowLabel key={label.name} label={label} />
            ))}
            {entry.labels.length > 2 ? (
              <Text fontSize={11} color={theme.tertiary}>
                {`+${entry.labels.length - 2}`}
              </Text>
            ) : null}
          </View>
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
          {entry.additions || entry.deletions ? (
            <DiffStats additions={entry.additions} deletions={entry.deletions} />
          ) : null}
        </View>
        <View
          layout={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 1 }}
          style={{ background: theme.separator }}
        />
      </View>
    </Pressable>
  );
}

function Bar(props: { readonly width: number; readonly height: number }) {
  const theme = useTheme();
  return (
    <View
      layout={{ width: props.width, height: props.height }}
      style={{ background: theme.subtle, cornerRadius: props.height / 2 }}
    />
  );
}

/** A row-shaped placeholder while the first page loads; static, so it never repaints. */
export function PullRequestListRowSkeleton(props: { readonly index: number }) {
  const theme = useTheme();
  const titleWidth = [240, 190, 260, 210, 170, 230][props.index % 6]!;
  return (
    <View layout={{ flexDirection: "row", gap: 12, paddingLeft: 16, paddingRight: 16 }}>
      <View layout={{ paddingTop: 10 }}>
        <View
          layout={{ width: 20, height: 20 }}
          style={{ background: theme.subtle, cornerRadius: 10 }}
        />
      </View>
      <View layout={{ flex: 1, gap: 8, paddingTop: 12, paddingBottom: 12 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View
            layout={{ width: 16, height: 16 }}
            style={{ background: theme.subtle, cornerRadius: 8 }}
          />
          <Bar width={120} height={10} />
        </View>
        <Bar width={titleWidth} height={14} />
        <Bar width={70} height={10} />
        <View
          layout={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 1 }}
          style={{ background: theme.separator }}
        />
      </View>
    </View>
  );
}
