import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ThreadRowProviderInstance } from "@t3tools/client-runtime/state/thread-provider-instance";
import {
  resolveSidebarRowLines,
  type SidebarRowLayout,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import {
  findSearchTokenRanges,
  splitSearchText,
  type SearchTextPart,
} from "@t3tools/shared/paletteSearch";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon, type ProjectFaviconSource } from "../../ui/ProjectFavicon.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { ProviderIcon, ProviderInstanceIcon } from "../modelPicker/ProviderIcon.tsx";
import { readThreadRowMetrics, type ThreadRowMetrics } from "./threadRowMetrics.ts";

const MACHINE_SYMBOLS: Record<EnvironmentMachineKind, string> = {
  server: "server.rack",
  cloud: "cloud",
  linux: "terminal",
  desktop: "desktopcomputer",
  laptop: "laptopcomputer",
  "mac-mini": "macmini",
  "mac-studio": "macstudio",
};

const INLINE_ROW_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 4,
};
const PROVIDER_ROW_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
};
const HISTORY_ICON_LAYOUT = { marginRight: -4 } as const;
const PROVIDER_NAME_LAYOUT = { marginLeft: 6, maxWidth: 140, flexShrink: 1 } as const;
const FLEX_GROW_LAYOUT = { flex: 1 } as const;
const FLEX_SHRINK_LAYOUT = { flexShrink: 1 } as const;
const FLEX_NONE_LAYOUT = { flexShrink: 0 } as const;
// The title keeps room for a few letters beside badges that do not shrink.
const TITLE_GROW_LAYOUT = { flex: 1, minWidth: 48 } as const;
const TITLE_SHRINK_LAYOUT = { flexShrink: 1, minWidth: 48 } as const;
const BADGE_PRESSABLE_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 4,
  marginTop: -10,
  marginBottom: -10,
  marginLeft: -10,
  marginRight: -10,
  padding: 10,
};
const FADE_OPACITY = 0.55;
const FADE_STYLE = { opacity: FADE_OPACITY } as const;
const TITLE_PART_SHRINK_LAYOUT = { flexShrink: 1 } as const;
const TITLE_PART_KEEP_LAYOUT = { flexShrink: 0 } as const;

/** A title's parts when a search matches it, for {@link HighlightedTitle}; null otherwise. */
export function searchTitleParts(title: string, query: string | undefined) {
  if (query === undefined || query.trim() === "") return null;
  const ranges = findSearchTokenRanges(title, query);
  return ranges.length === 0 ? null : splitSearchText(title, ranges);
}

/** A searched title on one line, the matches bold and the rest regular, like Claude's results. */
export function HighlightedTitle(props: {
  readonly metrics: ThreadRowMetrics;
  readonly parts: ReadonlyArray<SearchTextPart>;
  readonly color: string;
  readonly style?: { readonly opacity: number } | undefined;
}) {
  return (
    <View layout={props.metrics.highlightedTitle}>
      {props.parts.map((part) => (
        <Text
          key={part.start}
          {...props.metrics.body}
          fontWeight={part.highlighted ? "bold" : "regular"}
          color={props.color}
          numberOfLines={1}
          // The parts meet at spaces, and core-text gives a trailing space no width.
          iosRenderer="label"
          layout={part.highlighted ? TITLE_PART_KEEP_LAYOUT : TITLE_PART_SHRINK_LAYOUT}
          {...(props.style === undefined ? {} : { style: props.style })}
        >
          {part.text}
        </Text>
      ))}
    </View>
  );
}
const VISIBLE_ROW_LINES = ["top", "middle", "bottom"] as const;

export interface ThreadRowPrDisplay {
  readonly icon: string;
  readonly label: string;
  readonly color: string;
  readonly onPress?: () => void;
}

export interface ThreadRowItemContent {
  /** The row's text colors on its surface; the screen's when absent. */
  readonly tone?: { readonly foreground: string; readonly tertiary: string; readonly time: string };
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly titleColor?: string;
  readonly titleDimmed?: boolean;
  /** The list's search; the title shows its matches bold. */
  readonly searchQuery?: string;
  /** Draws the title at regular weight: the row is busy, or read with nothing new. */
  readonly recede?: boolean;
  /** Dims the whole card while its thread is busy. */
  readonly fade?: boolean;
  readonly project: {
    readonly title: string;
    readonly workspaceRoot: string | null;
    readonly faviconPath: string | null | undefined;
    readonly projectIcon: EnvironmentProject["projectIcon"];
  } | null;
  /** Projects whose icons the row tries, in order, when its own checkout has none. */
  readonly projectIconFallbacks?: ReadonlyArray<ProjectFaviconSource> | undefined;
  readonly branch: string | null;
  readonly isWorktree?: boolean;
  readonly issues: ReadonlyArray<{ readonly displayKey: string }> | undefined;
  /** Makes the linked issue badge a button; the settings preview leaves it inert. */
  readonly issueAction?: (() => void) | undefined;
  readonly pr: ThreadRowPrDisplay | null;
  readonly environmentLabel: string | null;
  readonly environmentMachine: EnvironmentMachineKind | undefined;
  readonly agents: {
    readonly instance: ThreadRowProviderInstance;
    readonly historyDrivers: ReadonlyArray<string>;
    readonly iconUrl: string | undefined;
    readonly nameLabel: string | null;
  } | null;
  readonly subagents: number;
  readonly timeLabel: string;
}

function isTextItem(token: SidebarRowToken): boolean {
  return (
    token.id === "title" ||
    token.id === "projectName" ||
    (token.id === "environment" && token.form !== "compact") ||
    (token.id === "branch" && token.form !== "compact")
  );
}

/** apps/mobile's ThreadWorktreeSymbol: a folder with a branch badge, for a thread in a worktree. */
function WorktreeIcon(props: {
  readonly size: number;
  readonly color: string;
  readonly opacity: number;
}) {
  const badgeSize = Math.max(7, Math.round((9 * props.size) / 16));
  const offset = -Math.round(props.size / 6);
  return (
    <View layout={{ width: props.size, height: props.size }}>
      <Icon name="folder" size={props.size} color={props.color} opacity={props.opacity} />
      <View layout={{ position: "absolute", right: offset, bottom: offset }}>
        <Icon
          name="arrow.triangle.branch"
          size={badgeSize}
          color={props.color}
          opacity={props.opacity}
        />
      </View>
    </View>
  );
}

/** Null when the thread has nothing to show for the item. */
export function renderThreadRowToken(
  token: SidebarRowToken,
  content: ThreadRowItemContent,
  theme: Theme,
  metrics: ThreadRowMetrics = readThreadRowMetrics(),
): ReactNode {
  const fade = content.fade === true;
  const opacity = fade ? FADE_OPACITY : 1;
  const dimStyle = fade ? FADE_STYLE : undefined;
  const foreground = content.tone?.foreground ?? theme.foreground;
  const tertiary = content.tone?.tertiary ?? theme.tertiary;

  switch (token.id) {
    case "title": {
      const parts = searchTitleParts(content.title, content.searchQuery);
      if (parts !== null) {
        return (
          <HighlightedTitle
            metrics={metrics}
            parts={parts}
            color={foreground}
            style={content.titleDimmed || fade ? FADE_STYLE : undefined}
          />
        );
      }
      return (
        <Text
          {...metrics.body}
          fontWeight={content.recede === true ? "regular" : "medium"}
          color={content.titleColor ?? foreground}
          numberOfLines={token.form === "truncate" ? 1 : 2}
          ellipsizeMode="tail"
          layout={metrics.titleText}
          style={content.titleDimmed || fade ? FADE_STYLE : undefined}
        >
          {content.title}
        </Text>
      );
    }
    case "projectIcon":
      return content.project === null ? null : (
        <ProjectFavicon
          environmentId={content.environmentId}
          projectTitle={content.project.title}
          workspaceRoot={content.project.workspaceRoot}
          faviconPath={content.project.faviconPath}
          projectIcon={content.project.projectIcon}
          size={metrics.projectIconSize}
          opacity={opacity}
          {...(content.projectIconFallbacks === undefined
            ? {}
            : { fallbackProjects: content.projectIconFallbacks })}
        />
      );
    case "projectName":
      if (!content.project?.title) return null;
      return (
        <Text
          {...metrics.label}
          color={tertiary}
          numberOfLines={1}
          iosRenderer="core-text"
          ellipsizeMode="tail"
          style={dimStyle}
        >
          {content.project.title}
        </Text>
      );
    case "environment": {
      if (content.environmentLabel === null) return null;
      const iconName = content.environmentMachine
        ? MACHINE_SYMBOLS[content.environmentMachine]
        : "desktopcomputer";
      if (token.form === "compact") {
        return (
          <Icon name={iconName} size={metrics.machineIconSize} color={tertiary} opacity={opacity} />
        );
      }
      return (
        <View layout={INLINE_ROW_LAYOUT}>
          <Icon name={iconName} size={metrics.machineIconSize} color={tertiary} opacity={opacity} />
          <Text
            {...metrics.label}
            color={tertiary}
            numberOfLines={1}
            iosRenderer="core-text"
            ellipsizeMode="tail"
            layout={FLEX_SHRINK_LAYOUT}
            style={dimStyle}
          >
            {content.environmentLabel}
          </Text>
        </View>
      );
    }
    case "branch": {
      if (!content.branch) return null;
      const branchIcon = content.isWorktree ? (
        <WorktreeIcon size={metrics.machineIconSize} color={tertiary} opacity={opacity} />
      ) : (
        <Icon
          name="arrow.triangle.branch"
          size={metrics.machineIconSize}
          color={tertiary}
          opacity={opacity}
        />
      );
      if (token.form === "compact") return branchIcon;
      return (
        <View layout={INLINE_ROW_LAYOUT}>
          {branchIcon}
          <Text
            {...metrics.label}
            color={tertiary}
            numberOfLines={1}
            iosRenderer="core-text"
            ellipsizeMode="tail"
            layout={FLEX_SHRINK_LAYOUT}
            style={dimStyle}
          >
            {content.branch}
          </Text>
        </View>
      );
    }
    case "pullRequest": {
      if (content.pr === null) return null;
      const pr = content.pr;
      const badge = (
        <View layout={INLINE_ROW_LAYOUT}>
          <Icon name={pr.icon} size={12} color={pr.color} opacity={opacity} />
          <Text
            {...metrics.label}
            numberOfLines={1}
            iosRenderer="core-text"
            color={pr.color}
            style={dimStyle}
          >
            {pr.label}
          </Text>
        </View>
      );
      return pr.onPress ? <Pressable onPress={pr.onPress}>{badge}</Pressable> : badge;
    }
    case "issues": {
      const issues = content.issues;
      const first = issues?.[0];
      if (!issues || !first) return null;
      const badge = (
        <View layout={INLINE_ROW_LAYOUT}>
          <Icon name="git.issue" size={12} color={tertiary} opacity={opacity} />
          <Text
            {...metrics.label}
            color={tertiary}
            numberOfLines={1}
            iosRenderer="core-text"
            style={dimStyle}
          >
            {issues.length === 1 ? first.displayKey.replace(/^#/, "") : `+${issues.length}`}
          </Text>
        </View>
      );
      return content.issueAction ? (
        <Pressable onPress={content.issueAction} layout={BADGE_PRESSABLE_LAYOUT}>
          {badge}
        </Pressable>
      ) : (
        badge
      );
    }
    case "agents": {
      if (content.agents === null) return null;
      const { instance, historyDrivers, iconUrl, nameLabel } = content.agents;
      return (
        <View layout={PROVIDER_ROW_LAYOUT}>
          {historyDrivers.map((driver, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- positional history slots
            <View key={index} layout={HISTORY_ICON_LAYOUT}>
              <ProviderIcon driver={driver} size={12} opacity={0.3 * opacity} />
            </View>
          ))}
          <ProviderInstanceIcon
            driver={instance.driverKind}
            size={14}
            iconUrl={iconUrl}
            displayName={instance.displayName}
            accentColor={instance.accentColor}
            showBadge={instance.showBadge}
            opacity={opacity}
          />
          {nameLabel === null ? null : (
            <Text
              {...metrics.label}
              color={tertiary}
              numberOfLines={1}
              iosRenderer="core-text"
              ellipsizeMode="tail"
              layout={PROVIDER_NAME_LAYOUT}
              style={dimStyle}
            >
              {nameLabel}
            </Text>
          )}
        </View>
      );
    }
    case "subagents": {
      if (content.subagents <= 0) return null;
      return (
        <View layout={INLINE_ROW_LAYOUT}>
          <Icon name="robot" size={12} color={tertiary} opacity={opacity} />
          <Text
            {...metrics.label}
            numberOfLines={1}
            iosRenderer="core-text"
            color={tertiary}
            style={dimStyle}
          >
            {String(content.subagents)}
          </Text>
        </View>
      );
    }
    case "time":
      return (
        <Text
          {...metrics.label}
          color={content.tone?.time ?? theme.tertiary}
          numberOfLines={1}
          iosRenderer="core-text"
          style={dimStyle}
        >
          {content.timeLabel}
        </Text>
      );
    case "spacer":
      return <View layout={FLEX_GROW_LAYOUT} />;
    case "terminals":
      return null;
  }
}

/** The lines of a thread card, laid out as `layout` says. */
export function ThreadRowLines(props: {
  readonly metrics: ThreadRowMetrics;
  readonly content: ThreadRowItemContent;
  readonly layout: SidebarRowLayout;
  readonly projectIconReplacement?: ReactNode;
  readonly error?: { readonly text: string; readonly color: string } | null;
  readonly status?: ReactNode;
  readonly topTrailing?: ReactNode;
  readonly belowTitle?: ReactNode;
}) {
  const theme = useTheme();
  const { content, layout, metrics } = props;
  const status = props.status ?? null;
  const titleLine =
    VISIBLE_ROW_LINES.find((line) => layout[line].some((token) => token.id === "title")) ?? "top";
  const titleLineIndex = VISIBLE_ROW_LINES.indexOf(titleLine);
  const nodes = new Map<SidebarRowToken, ReactNode>();
  const itemNode = (token: SidebarRowToken) => {
    if (nodes.has(token)) return nodes.get(token);
    const node =
      token.id === "time" && status !== null
        ? status
        : token.id === "projectIcon" &&
            props.projectIconReplacement !== undefined &&
            content.project !== null
          ? props.projectIconReplacement
          : renderThreadRowToken(token, content, theme, metrics);
    nodes.set(token, node);
    return node;
  };
  // A failed run's error takes the line under the title, even when that line would fold. It
  // replaces the line's text items and keeps its badges.
  const errorLine = props.error ? (titleLine === "bottom" ? "middle" : "bottom") : null;
  const resolvedLines = resolveSidebarRowLines({
    lines: layout,
    titleLine,
    keepLines: errorLine ? [...layout.keepLines, errorLine] : layout.keepLines,
    hasContent: (token) => itemNode(token) !== null,
  });
  const lines =
    errorLine && resolvedLines[errorLine] === null
      ? { ...resolvedLines, [errorLine]: [] }
      : resolvedLines;

  // The time ends the top line by default and then sits in the trailing slot, after the icons.
  const slotTime = layout.top.at(-1)?.id === "time" ? layout.top.at(-1) : undefined;
  // A hidden time leaves the status in the trailing slot, so a status is never lost.
  const timeShown = VISIBLE_ROW_LINES.some((line) =>
    layout[line].some((token) => token.id === "time"),
  );
  const trailing = slotTime ? itemNode(slotTime) : timeShown ? null : status;
  const showsTopTrailing = trailing !== null || Boolean(props.topTrailing);
  // Lines under the title start where the title text does.
  const hasLeadingProjectIcon = layout[titleLine]
    .slice(
      0,
      layout[titleLine].findIndex((token) => token.id === "title"),
    )
    .some((token) => token.id === "projectIcon" && content.project !== null);

  const renderItems = (tokens: ReadonlyArray<SidebarRowToken>, onTitleLine: boolean) =>
    tokens.map((token) => {
      const node = itemNode(token);
      if (node === null) return null;
      const grows =
        token.id === "spacer" ||
        (token.id === "title" && !tokens.some((other) => other.id === "spacer"));
      return (
        <View
          key={token.key}
          layout={
            token.id === "title"
              ? grows
                ? TITLE_GROW_LAYOUT
                : TITLE_SHRINK_LAYOUT
              : grows
                ? FLEX_GROW_LAYOUT
                : onTitleLine
                  ? isTextItem(token)
                    ? metrics.titleLineShrink
                    : metrics.titleLineFixed
                  : isTextItem(token)
                    ? FLEX_SHRINK_LAYOUT
                    : FLEX_NONE_LAYOUT
          }
        >
          {node}
        </View>
      );
    });

  const firstLine = VISIBLE_ROW_LINES.find((line) => lines[line] !== null);
  return (
    <>
      {VISIBLE_ROW_LINES.map((line, lineIndex) => {
        const tokens = lines[line];
        if (tokens === null) return null;
        const first = line === firstLine;
        const isTitleLine = line === titleLine;
        const shown =
          line === "top" && slotTime ? tokens.filter((token) => token !== slotTime) : tokens;
        return (
          <View key={line}>
            <View
              layout={metrics.lineLayout(
                isTitleLine,
                first,
                hasLeadingProjectIcon && lineIndex > titleLineIndex,
              )}
            >
              {line === errorLine && props.error ? (
                <>
                  <Text
                    {...metrics.label}
                    color={props.error.color}
                    numberOfLines={1}
                    iosRenderer="core-text"
                    ellipsizeMode="tail"
                    layout={FLEX_GROW_LAYOUT}
                  >
                    {props.error.text}
                  </Text>
                  {renderItems(
                    shown.filter((token) => !isTextItem(token) && token.id !== "spacer"),
                    isTitleLine,
                  )}
                </>
              ) : (
                renderItems(shown, isTitleLine)
              )}
              {line === "top" && showsTopTrailing ? (
                <View layout={isTitleLine ? metrics.titleTrailing : metrics.metadataTrailing}>
                  {props.topTrailing}
                  {trailing}
                </View>
              ) : null}
            </View>
            {isTitleLine && props.belowTitle ? (
              <View layout={hasLeadingProjectIcon ? metrics.searchInset : { marginTop: 4 }}>
                {props.belowTitle}
              </View>
            ) : null}
          </View>
        );
      })}
    </>
  );
}
