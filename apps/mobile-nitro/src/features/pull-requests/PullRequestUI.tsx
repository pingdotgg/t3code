import { isPendingPullRequestComment } from "@t3tools/client-runtime/pull-request-editing";
import type { PullRequestActor } from "@t3tools/contracts/pullRequest";
import { msg } from "gt-i18n";
import { Children, Fragment, isValidElement, memo, type ReactNode } from "react";
import { type ColorValue, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RelativeTimeText } from "../../ui/RelativeTimeText.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { useDiffCountColors } from "../review/useDiffColors.ts";
import { useTheme } from "../../ui/theme.ts";

/** When a comment was written, or that it is still being sent. */
export function CommentTime(props: {
  readonly comment: { readonly id: string; readonly createdAt: string };
  readonly color: ColorValue;
}) {
  const m = useMessages();
  return isPendingPullRequestComment(props.comment) ? (
    <Text fontSize={11} color={props.color}>
      {m(msg("Sending…"))}
    </Text>
  ) : (
    <RelativeTimeText timestamp={props.comment.createdAt} fontSize={11} color={props.color} />
  );
}

/** A full-width capsule button, like apps/mobile's Button; `tone` defaults to its contrast tone. */
export function PrimaryButton(props: {
  readonly label: string;
  readonly enabled: boolean;
  readonly tone?: "contrast" | "primary" | "secondary";
  readonly icon?: string;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const [background, enabledForeground] =
    props.tone === "primary"
      ? [theme.primary, theme.primaryForeground]
      : props.tone === "secondary"
        ? [theme.secondaryButton, theme.secondaryButtonForeground]
        : [theme.foreground, theme.screen];
  const foreground = props.enabled ? enabledForeground : theme.tertiary;
  return (
    <Pressable
      onPress={props.onPress}
      disabled={!props.enabled}
      layout={{
        height: 50,
        flexDirection: "row",
        gap: 8,
        justifyContent: "center",
        alignItems: "center",
      }}
      style={{
        background: props.enabled ? background : theme.groupedCard,
        cornerRadius: 25,
      }}
    >
      {props.icon === undefined ? null : <Icon name={props.icon} size={17} color={foreground} />}
      <Text fontSize={17} fontWeight="semibold" color={foreground}>
        {props.label}
      </Text>
    </Pressable>
  );
}

/** apps/mobile's PullRequestCardGroup: a rounded card whose rows get hairlines between them. */
export function CardGroup(props: { readonly children: ReactNode }) {
  const theme = useTheme();
  const rows = Children.toArray(props.children);
  return (
    <View style={{ background: theme.groupedCard, cornerRadius: 22 }}>
      {rows.map((row, index) => (
        <Fragment key={isValidElement(row) ? row.key : null}>
          {index === 0 ? null : (
            <View layout={{ height: 1 }} style={{ background: theme.separator }} />
          )}
          {row}
        </Fragment>
      ))}
    </View>
  );
}

/** apps/mobile's PullRequestCardRow. `expanded` draws a disclosure chevron instead of ›. */
export function CardRow(props: {
  readonly title: string;
  readonly icon: string;
  readonly tint?: ColorValue;
  readonly value?: string;
  readonly detail?: string;
  readonly destructive?: boolean;
  readonly expanded?: boolean;
  /** Draws the chevron for a row that opens a menu laid over it. */
  readonly menu?: boolean;
  readonly indent?: boolean;
  readonly children?: ReactNode;
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 46,
        paddingLeft: props.indent === true ? 48 : 16,
        paddingRight: 16,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <Icon
        name={props.icon}
        size={18}
        color={props.destructive === true ? theme.danger : (props.tint ?? theme.iconMuted)}
      />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text
          fontSize={14}
          fontWeight="medium"
          color={props.destructive === true ? theme.danger : theme.foreground}
          numberOfLines={0}
        >
          {props.title}
        </Text>
        {props.detail === undefined ? null : (
          <Text fontSize={12} color={theme.secondary} numberOfLines={2}>
            {props.detail}
          </Text>
        )}
      </View>
      {props.children ??
        (props.value === undefined ? null : (
          <Text
            fontSize={12}
            color={theme.secondary}
            numberOfLines={2}
            textAlign="end"
            layout={{ flexShrink: 1, maxWidth: 160 }}
          >
            {props.value}
          </Text>
        ))}
      {props.onPress !== undefined || props.menu === true ? (
        <Icon
          name={
            props.expanded === undefined
              ? "chevron.right"
              : props.expanded
                ? "chevron.up"
                : "chevron.down"
          }
          size={11}
          color={theme.iconMuted}
        />
      ) : null}
    </View>
  );
  return props.onPress === undefined ? (
    content
  ) : (
    <Pressable onPress={props.onPress}>{content}</Pressable>
  );
}

export function SectionHeading(props: { readonly title: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={17} fontWeight="semibold" color={theme.foreground}>
      {props.title}
    </Text>
  );
}

/** An actor's avatar, or a tinted circle with their initial. */
export function Avatar(props: { readonly actor: PullRequestActor | null; readonly size: number }) {
  const theme = useTheme();
  if (props.actor?.avatarUrl) return <RemoteImage url={props.actor.avatarUrl} size={props.size} />;
  return (
    <View
      layout={{
        width: props.size,
        height: props.size,
        justifyContent: "center",
        alignItems: "center",
      }}
      style={{ background: theme.subtle, cornerRadius: props.size / 2 }}
    >
      <Text fontSize={Math.round(props.size * 0.45)} fontWeight="semibold" color={theme.secondary}>
        {(props.actor?.login ?? "?").slice(0, 1).toUpperCase()}
      </Text>
    </View>
  );
}

/** A placeholder bar for content still loading, like apps/mobile's `bg-subtle-strong` blocks. */
export function SkeletonBar(props: {
  readonly width?: number;
  readonly height: number;
  /** Stretches across its column instead of taking `width`. */
  readonly flex?: boolean;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        height: props.height,
        ...(props.flex === true ? {} : { width: props.width ?? 48 }),
      }}
      style={{ background: theme.subtle, cornerRadius: Math.min(6, props.height / 2) }}
    />
  );
}

const DIFF_STATS_LAYOUT = { flexDirection: "row" as const, gap: 4 };
const countFormatter = new Intl.NumberFormat();
function formatCount(value: number): string {
  return value < 1000 && value > -1000 ? String(value) : countFormatter.format(value);
}

export const DiffStats = memo(function DiffStats(props: {
  readonly additions: number;
  readonly deletions: number;
}) {
  const diffColors = useDiffCountColors();
  return (
    <View layout={DIFF_STATS_LAYOUT}>
      <Text fontSize={12} fontWeight="medium" color={diffColors.added}>
        {`+${formatCount(props.additions)}`}
      </Text>
      <Text fontSize={12} fontWeight="medium" color={diffColors.removed}>
        {`−${formatCount(props.deletions)}`}
      </Text>
    </View>
  );
});

/** Error text in the danger color. */
export function ErrorText(props: { readonly message: string | null }) {
  const theme = useTheme();
  if (props.message === null) return null;
  return (
    <Text fontSize={14} color={theme.danger} numberOfLines={0}>
      {props.message}
    </Text>
  );
}
