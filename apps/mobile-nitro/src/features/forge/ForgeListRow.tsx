import { pullRequestLabelColor } from "@t3tools/client-runtime/pull-request-list";
import type { PullRequestActor } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect } from "react";
import { Text, View } from "react-nitro-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { relativeTime } from "../home/threadRowStatus.ts";
import { TextButton } from "./ForgeUI.tsx";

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

/** apps/mobile's ListRowLabel: a label as list rows show it, small, tinted by its color, truncating. */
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

/**
 * The row apps/mobile's PullRequestListRow and IssueListRow share: a status glyph, then the
 * author, scope and age, a two-line title, and labels with trailing status glyphs.
 */
export function ForgeListRow(props: {
  readonly icon: string;
  readonly iconColor: string;
  /** Drawn over the status glyph's corner, like a pull request's conflict warning. */
  readonly iconBadge?: ReactNode;
  readonly author: PullRequestActor | null;
  readonly scope: string;
  /** The number after the scope, in the tertiary color. */
  readonly number?: string;
  /** Glyphs between the scope and the age. */
  readonly meta?: ReactNode;
  readonly updatedAt: string;
  readonly nowMs: number;
  readonly title: string;
  readonly labels: ReadonlyArray<{ readonly name: string; readonly color: string | null }>;
  readonly trailing?: ReactNode;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const { labels } = props;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{ flexDirection: "row", gap: 12, paddingLeft: 16, paddingRight: 16 }}
      style={{ background: theme.screen }}
    >
      <View layout={{ paddingTop: 10, alignSelf: "flex-start" }}>
        <Icon name={props.icon} size={20} color={props.iconColor} />
        {props.iconBadge}
      </View>
      <View layout={{ flex: 1, gap: 4, paddingTop: 10, paddingBottom: 10 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <PullRequestAvatar actor={props.author} size={16} />
          <View layout={{ flex: 1, flexDirection: "row", gap: 4 }}>
            <Text
              fontSize={12}
              color={theme.secondary}
              numberOfLines={1}
              layout={{ flexShrink: 1 }}
            >
              {props.scope}
            </Text>
            {props.number === undefined ? null : (
              <Text fontSize={12} color={theme.tertiary}>
                {props.number}
              </Text>
            )}
          </View>
          {props.meta}
          <Text fontSize={11} color={theme.tertiary}>
            {relativeTime(props.updatedAt, props.nowMs)}
          </Text>
        </View>
        <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
          {props.title}
        </Text>
        {labels.length > 0 || props.trailing ? (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 4 }}>
              {labels.slice(0, 2).map((label) => (
                <ListRowLabel key={label.name} label={label} />
              ))}
              {labels.length > 2 ? (
                <Text fontSize={11} color={theme.tertiary}>
                  {`+${labels.length - 2}`}
                </Text>
              ) : null}
            </View>
            {props.trailing}
          </View>
        ) : null}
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
export function ForgeListRowSkeleton(props: { readonly index: number }) {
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

export const FORGE_LIST_SKELETON_ROWS = Array.from({ length: 8 }, (_, index) => ({
  type: "skeleton" as const,
  key: `skeleton:${index}`,
  data: { index },
}));

/** A failure above the rows: an environment or tracker whose items are missing from the list. */
export function ForgeListNotice(props: { readonly message: string }) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        gap: 8,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 8,
        paddingBottom: 8,
      }}
    >
      <Icon name="exclamationmark.triangle" size={14} color={theme.warning} />
      <Text fontSize={13} color={theme.secondary} numberOfLines={3} layout={{ flex: 1 }}>
        {props.message}
      </Text>
    </View>
  );
}

/**
 * The list's footer: loads the next page when it scrolls into view, as apps/mobile's
 * onEndReached, and offers Load more for a page too short to scroll, or Try again after a failure.
 */
export function ForgeListMoreRow(props: {
  readonly loading: boolean;
  readonly error: string | null;
  readonly onLoadMore: () => void;
  readonly onRetry: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const idle = !props.loading && props.error === null;
  // The native List mounts this cell as it nears the viewport; give it a new key per page.
  useEffect(() => {
    if (idle) props.onLoadMore();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per mounted footer, not per render
  }, []);
  if (props.error !== null && !props.loading)
    return (
      <View
        layout={{ alignItems: "center", gap: 4, paddingLeft: 32, paddingRight: 32, paddingTop: 12 }}
      >
        <Text fontSize={12} color={theme.secondary} numberOfLines={3} textAlign="center">
          {props.error}
        </Text>
        <TextButton label={m(msg("Try again"))} onPress={props.onRetry} />
      </View>
    );
  return <TextButton label={m(msg("Load more"))} busy={props.loading} onPress={props.onLoadMore} />;
}
