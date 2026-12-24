import { pullRequestLabelColor } from "@t3tools/client-runtime/pull-request-list";
import type { PullRequestActor } from "@t3tools/contracts/pullRequest";
import { msg } from "gt-i18n";
import { memo, type ReactNode, useEffect } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { colorWithAlpha, type Theme, useTheme } from "../../ui/theme.ts";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { TextButton } from "./ForgeUI.tsx";

const ROW_PRESSABLE_LAYOUT = {
  flexDirection: "row" as const,
  gap: 12,
  paddingLeft: 16,
  paddingRight: 16,
};
const ICON_WRAP_LAYOUT = { paddingTop: 10, alignSelf: "flex-start" as const };
const CONTENT_COL_LAYOUT = { flex: 1, paddingTop: 10, paddingBottom: 10 };
const HEADER_ROW_LAYOUT = { flexDirection: "row" as const, alignItems: "center" as const };
const SCOPE_ROW_LAYOUT = { flex: 1, flexDirection: "row" as const, gap: 4, marginLeft: 6 };
const AGE_TEXT_LAYOUT = { marginLeft: 6 } as const;
const TITLE_LAYOUT = { marginTop: 4 } as const;
const FLEX_SHRINK_ONE_LAYOUT = { flexShrink: 1 } as const;
const FOOTER_ROW_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  minHeight: 20,
  marginTop: 4,
};
const COLLAPSED_FOOTER_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  height: 0,
};
const LABELS_ROW_LAYOUT = {
  flex: 1,
  flexDirection: "row" as const,
  alignItems: "center" as const,
};
const COLLAPSED_LAYOUT = { width: 0, height: 0 } as const;
const MARGIN_LEFT_4_LAYOUT = { marginLeft: 4 } as const;
const SEPARATOR_LAYOUT = {
  position: "absolute" as const,
  left: 0,
  right: 0,
  bottom: 0,
  height: 1,
};
const LABEL_PILL_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  flexShrink: 1,
  maxWidth: 160,
  paddingLeft: 6,
  paddingRight: 6,
  paddingTop: 2,
  paddingBottom: 2,
};
const LABEL_PILL_GAP_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  flexShrink: 1,
  maxWidth: 160,
  marginLeft: 4,
  paddingLeft: 6,
  paddingRight: 6,
  paddingTop: 2,
  paddingBottom: 2,
};
const LABEL_TEXT_GAP_LAYOUT = { flexShrink: 1, marginLeft: 4 } as const;
const LABEL_DOT_LAYOUT = { width: 5, height: 5 } as const;

const themeRowStylesCache = new WeakMap<
  Theme,
  {
    readonly screenBg: { readonly background: string };
    readonly selectedBg: { readonly background: string };
    readonly separatorBg: { readonly background: string };
    readonly fallbackLabelBg: { readonly background: string; readonly cornerRadius: 6 };
  }
>();

function themeRowStyles(theme: Theme) {
  let styles = themeRowStylesCache.get(theme);
  if (styles === undefined) {
    styles = {
      // Clear, so the row sits on its list's surface: the screen, or a split view's drawer.
      screenBg: { background: theme.screenClear },
      selectedBg: { background: theme.splitSelection },
      separatorBg: { background: theme.separator },
      fallbackLabelBg: { background: theme.subtle, cornerRadius: 6 },
    };
    themeRowStylesCache.set(theme, styles);
  }
  return styles;
}

const labelPillStyleCache = new Map<
  string,
  { readonly background: string; readonly cornerRadius: 6 }
>();
const labelDotStyleCache = new Map<
  string,
  { readonly background: string; readonly cornerRadius: 3 }
>();

function labelStyles(color: string) {
  let pill = labelPillStyleCache.get(color);
  if (pill === undefined) {
    if (labelPillStyleCache.size > 256) labelPillStyleCache.clear();
    pill = { background: colorWithAlpha(color, 0x20 / 255), cornerRadius: 6 };
    labelPillStyleCache.set(color, pill);
  }
  let dot = labelDotStyleCache.get(color);
  if (dot === undefined) {
    if (labelDotStyleCache.size > 256) labelDotStyleCache.clear();
    dot = { background: color, cornerRadius: 3 };
    labelDotStyleCache.set(color, dot);
  }
  return { pill, dot };
}

const avatarLayoutBySize = new Map<
  number,
  {
    readonly width: number;
    readonly height: number;
    readonly alignItems: "center";
    readonly justifyContent: "center";
  }
>();

function avatarFallbackLayout(size: number) {
  let layout = avatarLayoutBySize.get(size);
  if (layout === undefined) {
    layout = { width: size, height: size, alignItems: "center", justifyContent: "center" };
    avatarLayoutBySize.set(size, layout);
  }
  return layout;
}

/** An author's avatar, or their initial on a grouped-card disc when the host sends none. */
export const PullRequestAvatar = memo(function PullRequestAvatar(props: {
  readonly actor: PullRequestActor | null;
  readonly size: number;
}) {
  const theme = useTheme();
  if (props.actor?.avatarUrl) return <RemoteImage url={props.actor.avatarUrl} size={props.size} />;
  return (
    <View
      layout={avatarFallbackLayout(props.size)}
      style={{ background: theme.groupedCard, cornerRadius: props.size / 2 }}
    >
      <Text fontSize={props.size * 0.45} fontWeight="medium" color={theme.secondary}>
        {props.actor ? ([...props.actor.login][0]?.toUpperCase() ?? "?") : "?"}
      </Text>
    </View>
  );
});

/** apps/mobile's ListRowLabel: a label as list rows show it, small, tinted by its color, truncating. */
const ListRowLabelSlot = memo(function ListRowLabelSlot(props: {
  readonly label: { readonly name: string; readonly color: string | null } | undefined;
  readonly gapBefore?: boolean;
}) {
  const theme = useTheme();
  const label = props.label;
  const color = label ? pullRequestLabelColor(label.color) : null;
  const styles = color ? labelStyles(color) : null;
  const visible = label !== undefined;
  return (
    <View
      layout={
        visible ? (props.gapBefore ? LABEL_PILL_GAP_LAYOUT : LABEL_PILL_LAYOUT) : COLLAPSED_LAYOUT
      }
      style={visible ? (styles ? styles.pill : themeRowStyles(theme).fallbackLabelBg) : undefined}
    >
      <View
        layout={visible && styles ? LABEL_DOT_LAYOUT : COLLAPSED_LAYOUT}
        style={visible && styles ? styles.dot : undefined}
      />
      <Text
        fontSize={11}
        fontWeight="medium"
        color={theme.secondary}
        numberOfLines={1}
        iosRenderer="core-text"
        layout={visible && styles ? LABEL_TEXT_GAP_LAYOUT : FLEX_SHRINK_ONE_LAYOUT}
      >
        {label ? label.name : ""}
      </Text>
    </View>
  );
});

/**
 * The row apps/mobile's PullRequestListRow and IssueListRow share: a status glyph, then the
 * author, scope and age, a two-line title, and labels with trailing status glyphs.
 */
export const ForgeListRow = memo(function ForgeListRow(props: {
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
  /** Allows callers with an always-mounted trailing slot to signal when it has visible content. */
  readonly hasTrailing?: boolean;
  /** Keeps the footer row height reserved while diff/check metadata hydrates. */
  readonly reserveFooter?: boolean;
  readonly selected?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const rowStyles = themeRowStyles(theme);
  const { labels } = props;
  const hasFooter =
    props.reserveFooter === true ||
    labels.length > 0 ||
    (props.hasTrailing ?? Boolean(props.trailing));
  return (
    <Pressable
      onPress={props.onPress}
      layout={ROW_PRESSABLE_LAYOUT}
      style={props.selected === true ? rowStyles.selectedBg : rowStyles.screenBg}
    >
      <View layout={ICON_WRAP_LAYOUT}>
        <Icon name={props.icon} size={20} color={props.iconColor} />
        {props.iconBadge}
      </View>
      <View layout={CONTENT_COL_LAYOUT}>
        <View layout={HEADER_ROW_LAYOUT}>
          <PullRequestAvatar actor={props.author} size={16} />
          <View layout={SCOPE_ROW_LAYOUT}>
            <Text
              fontSize={12}
              color={theme.secondary}
              numberOfLines={1}
              iosRenderer="core-text"
              layout={FLEX_SHRINK_ONE_LAYOUT}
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
          <Text fontSize={11} color={theme.tertiary} layout={AGE_TEXT_LAYOUT}>
            {formatCompactRelativeTime(props.updatedAt, m, props.nowMs)}
          </Text>
        </View>
        <Text
          fontSize={16}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={2}
          layout={TITLE_LAYOUT}
        >
          {props.title}
        </Text>
        <View layout={hasFooter ? FOOTER_ROW_LAYOUT : COLLAPSED_FOOTER_LAYOUT}>
          <View layout={LABELS_ROW_LAYOUT}>
            <ListRowLabelSlot label={labels[0]} />
            <ListRowLabelSlot label={labels[1]} gapBefore />
            <Text
              fontSize={11}
              color={theme.tertiary}
              layout={labels.length > 2 ? MARGIN_LEFT_4_LAYOUT : COLLAPSED_LAYOUT}
            >
              {labels.length > 2 ? `+${labels.length - 2}` : ""}
            </Text>
          </View>
          {props.trailing}
        </View>
        <View layout={SEPARATOR_LAYOUT} style={rowStyles.separatorBg} />
      </View>
    </Pressable>
  );
});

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

const NOTICE_LAYOUT = {
  flexDirection: "row" as const,
  gap: 8,
  paddingLeft: 16,
  paddingRight: 16,
  paddingTop: 8,
  paddingBottom: 8,
};

/** A failure above the rows: an environment or tracker whose items are missing from the list. */
export function ForgeListNotice(props: { readonly message: string }) {
  const theme = useTheme();
  return (
    <View layout={NOTICE_LAYOUT}>
      <Icon name="exclamationmark.triangle" size={14} color={theme.iconMuted} />
      <Text fontSize={13} color={theme.muted} numberOfLines={3} layout={{ flex: 1 }}>
        {props.message}
      </Text>
    </View>
  );
}

/** The row that stands for several failures; while expanded, a ForgeListNoticeDetail follows for each. */
export function ForgeListNoticeGroup(props: {
  readonly title: string;
  readonly expanded: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityTitle={props.expanded ? m(msg("Hide details")) : m(msg("Show details"))}
      layout={{ ...NOTICE_LAYOUT, alignItems: "center", minHeight: 44 }}
    >
      <Icon name="exclamationmark.triangle" size={14} color={theme.iconMuted} />
      <Text fontSize={13} color={theme.muted} layout={{ flex: 1 }}>
        {props.title}
      </Text>
      <Icon
        name={props.expanded ? "chevron.up" : "chevron.down"}
        size={11}
        color={theme.iconMuted}
      />
    </Pressable>
  );
}

export function ForgeListNoticeDetail(props: { readonly message: string }) {
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 38, paddingRight: 16, paddingBottom: 12 }}>
      <Text fontSize={13} color={theme.muted}>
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
