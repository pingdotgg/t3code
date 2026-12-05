import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ThreadRowProviderInstance } from "@t3tools/client-runtime/state/thread-provider-instance";
import {
  resolveSidebarRowLines,
  type SidebarRowLayout,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { ProviderIcon, ProviderInstanceIcon } from "../modelPicker/ProviderIcon.tsx";

const TITLE_LINE_HEIGHT = 23;
const METADATA_LINE_HEIGHT = 17;
const PROJECT_ICON_SIZE = 20;

const MACHINE_SYMBOLS: Record<EnvironmentMachineKind, string> = {
  server: "server.rack",
  cloud: "cloud",
  linux: "terminal",
  desktop: "desktopcomputer",
  laptop: "laptopcomputer",
  "mac-mini": "macmini",
  "mac-studio": "macstudio",
};

const ROW_TOP_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "flex-start" as const,
  gap: 8,
  minHeight: TITLE_LINE_HEIGHT,
};
const ROW_META_INSET_LAYOUT = {
  marginTop: 4,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 8,
  minHeight: METADATA_LINE_HEIGHT,
  paddingLeft: PROJECT_ICON_SIZE + 8,
};
const ROW_META_FLUSH_LAYOUT = {
  marginTop: 4,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 8,
  minHeight: METADATA_LINE_HEIGHT,
  paddingLeft: 0,
};
const ICON_WRAP_LAYOUT = { height: TITLE_LINE_HEIGHT, justifyContent: "center" as const };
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
const PROVIDER_NAME_LAYOUT = { marginLeft: 6, maxWidth: 140 } as const;
const FLEX_GROW_LAYOUT = { flex: 1 } as const;
const WAITING_GROW_LAYOUT = { flex: 1, minWidth: 0 } as const;
const FLEX_SHRINK_LAYOUT = { flexShrink: 1 } as const;
const WAITING_SIBLING_TEXT_LAYOUT = { flexShrink: 1, maxWidth: "45%" } as const;
const FLEX_NONE_LAYOUT = { flexShrink: 0 } as const;

export interface ThreadRowPrDisplay {
  readonly icon: string;
  readonly label: string;
  readonly color: string;
  readonly onPress?: () => void;
}

export interface ThreadRowItemContent {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly titleDimmed?: boolean;
  readonly recede?: boolean;
  readonly project: {
    readonly title: string;
    readonly workspaceRoot: string | null;
    readonly faviconPath: string | null | undefined;
    readonly projectIcon: EnvironmentProject["projectIcon"];
  } | null;
  readonly branch: string | null;
  readonly issues: ReadonlyArray<{ readonly displayKey: string }> | undefined;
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
    (token.id === "branch" && token.form !== "compact") ||
    token.id === "issues"
  );
}

export function renderThreadRowToken(
  token: SidebarRowToken,
  content: ThreadRowItemContent,
  theme: Theme,
): ReactNode {
  const recede = content.recede === true;
  const opacity = recede ? 0.55 : 1;
  const dimStyle = recede ? { opacity: 0.55 } : undefined;

  switch (token.id) {
    case "title":
      return (
        <Text
          fontSize={16}
          lineHeight={TITLE_LINE_HEIGHT}
          fontWeight={recede ? "regular" : "medium"}
          color={theme.foreground}
          numberOfLines={token.form === "truncate" ? 1 : 2}
          ellipsizeMode="tail"
          style={content.titleDimmed || recede ? { opacity: 0.55 } : undefined}
        >
          {content.title}
        </Text>
      );
    case "projectIcon":
      if (content.project === null) return null;
      return (
        <View layout={ICON_WRAP_LAYOUT}>
          <ProjectFavicon
            environmentId={content.environmentId}
            projectTitle={content.project.title}
            workspaceRoot={content.project.workspaceRoot}
            faviconPath={content.project.faviconPath}
            projectIcon={content.project.projectIcon}
            size={PROJECT_ICON_SIZE}
            opacity={opacity}
          />
        </View>
      );
    case "projectName":
      if (!content.project?.title) return null;
      return (
        <Text
          fontSize={13}
          lineHeight={METADATA_LINE_HEIGHT}
          color={theme.tertiary}
          numberOfLines={1}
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
        return <Icon name={iconName} size={13} color={theme.tertiary} opacity={opacity} />;
      }
      return (
        <View layout={INLINE_ROW_LAYOUT}>
          <Icon name={iconName} size={13} color={theme.tertiary} opacity={opacity} />
          <Text
            fontSize={13}
            lineHeight={METADATA_LINE_HEIGHT}
            color={theme.tertiary}
            numberOfLines={1}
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
      if (token.form === "compact") {
        return (
          <Icon name="arrow.triangle.branch" size={12} color={theme.tertiary} opacity={opacity} />
        );
      }
      return (
        <View layout={INLINE_ROW_LAYOUT}>
          <Icon name="arrow.triangle.branch" size={12} color={theme.tertiary} opacity={opacity} />
          <Text
            fontSize={13}
            lineHeight={METADATA_LINE_HEIGHT}
            color={theme.tertiary}
            numberOfLines={1}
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
          <Text fontSize={13} lineHeight={METADATA_LINE_HEIGHT} color={pr.color} style={dimStyle}>
            {pr.label}
          </Text>
        </View>
      );
      return pr.onPress ? <Pressable onPress={pr.onPress}>{badge}</Pressable> : badge;
    }
    case "issues": {
      const issues = content.issues;
      if (!issues || issues.length === 0) return null;
      const label =
        issues.length <= 2
          ? issues.map((issue) => issue.displayKey).join(", ")
          : `${issues[0]?.displayKey ?? ""} +${issues.length - 1}`;
      return (
        <View layout={INLINE_ROW_LAYOUT}>
          <Icon
            name="smallcircle.filled.circle"
            size={12}
            color={theme.tertiary}
            opacity={opacity}
          />
          <Text
            fontSize={13}
            lineHeight={METADATA_LINE_HEIGHT}
            color={theme.tertiary}
            numberOfLines={1}
            ellipsizeMode="tail"
            layout={FLEX_SHRINK_LAYOUT}
            style={dimStyle}
          >
            {label}
          </Text>
        </View>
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
              fontSize={12}
              color={theme.tertiary}
              numberOfLines={1}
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
          <Icon name="person.2" size={12} color={theme.tertiary} opacity={opacity} />
          <Text
            fontSize={13}
            lineHeight={METADATA_LINE_HEIGHT}
            color={theme.tertiary}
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
          fontSize={13}
          lineHeight={METADATA_LINE_HEIGHT}
          color={theme.tertiary}
          numberOfLines={1}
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

export function ThreadRowLines(props: {
  readonly content: ThreadRowItemContent;
  readonly layout: SidebarRowLayout;
  readonly error?: { readonly text: string; readonly color: string } | null;
  readonly waitingLabel?: string | null;
  readonly status?: ReactNode;
  readonly topTrailing?: ReactNode;
  readonly belowTitle?: ReactNode;
}) {
  const theme = useTheme();
  const { content, layout } = props;
  const status = props.status ?? null;
  const nodes = new Map<SidebarRowToken, ReactNode>();
  const itemNode = (token: SidebarRowToken) => {
    if (nodes.has(token)) return nodes.get(token);
    const node =
      token.id === "time" && status !== null ? status : renderThreadRowToken(token, content, theme);
    nodes.set(token, node);
    return node;
  };
  const titleLine =
    (["top", "middle", "bottom"] as const).find((line) =>
      layout[line].some((token) => token.id === "title"),
    ) ?? "top";
  const detailLine =
    props.error || props.waitingLabel ? (titleLine === "bottom" ? "middle" : "bottom") : null;
  const resolvedLines = resolveSidebarRowLines({
    lines: layout,
    titleLine,
    keepLines: detailLine ? [...layout.keepLines, detailLine] : layout.keepLines,
    hasContent: (token) => itemNode(token) !== null,
  });
  const lines =
    detailLine && resolvedLines[detailLine] === null
      ? { ...resolvedLines, [detailLine]: [] }
      : resolvedLines;

  const slotTime = layout.top.at(-1)?.id === "time" ? layout.top.at(-1) : undefined;
  const timeShown = (["top", "middle", "bottom"] as const).some((line) =>
    layout[line].some((token) => token.id === "time"),
  );
  const trailing = slotTime ? itemNode(slotTime) : timeShown ? null : status;
  const hasLeadingProjectIcon = layout[titleLine]
    .slice(
      0,
      layout[titleLine].findIndex((token) => token.id === "title"),
    )
    .some((token) => token.id === "projectIcon" && content.project !== null);

  const renderItems = (tokens: ReadonlyArray<SidebarRowToken>, capTextWidth = false) =>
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
            grows
              ? FLEX_GROW_LAYOUT
              : isTextItem(token)
                ? capTextWidth
                  ? WAITING_SIBLING_TEXT_LAYOUT
                  : FLEX_SHRINK_LAYOUT
                : FLEX_NONE_LAYOUT
          }
        >
          {node}
        </View>
      );
    });

  return (
    <>
      {(["top", "middle", "bottom"] as const).map((line) => {
        const tokens = lines[line];
        if (tokens === null) return null;
        const isTitleLine = line === titleLine;
        const shown =
          line === "top" && slotTime ? tokens.filter((token) => token !== slotTime) : tokens;
        const rowLayout = isTitleLine
          ? ROW_TOP_LAYOUT
          : hasLeadingProjectIcon
            ? ROW_META_INSET_LAYOUT
            : ROW_META_FLUSH_LAYOUT;

        return (
          <View key={line}>
            <View layout={rowLayout}>
              {line === detailLine && props.error ? (
                <>
                  <Text
                    fontSize={13}
                    lineHeight={METADATA_LINE_HEIGHT}
                    color={props.error.color}
                    numberOfLines={1}
                    ellipsizeMode="tail"
                    layout={FLEX_GROW_LAYOUT}
                  >
                    {props.error.text}
                  </Text>
                  {renderItems(
                    shown.filter((token) => !isTextItem(token) && token.id !== "spacer"),
                  )}
                </>
              ) : line === detailLine && props.waitingLabel ? (
                (() => {
                  const waitingNode = (
                    <Text
                      key="waiting-detail"
                      fontSize={13}
                      lineHeight={METADATA_LINE_HEIGHT}
                      color={theme.muted}
                      numberOfLines={1}
                      ellipsizeMode="tail"
                      layout={WAITING_GROW_LAYOUT}
                    >
                      {props.waitingLabel}
                    </Text>
                  );
                  const spacerIndex = shown.findIndex((token) => token.id === "spacer");
                  if (spacerIndex !== -1) {
                    return (
                      <>
                        {renderItems(shown.slice(0, spacerIndex), true)}
                        {waitingNode}
                        {renderItems(shown.slice(spacerIndex + 1), true)}
                      </>
                    );
                  }
                  const trailingStart = shown.findIndex(
                    (token) => !isTextItem(token) && token.id !== "environment",
                  );
                  if (trailingStart === -1) {
                    return (
                      <>
                        {renderItems(shown, true)}
                        {waitingNode}
                      </>
                    );
                  }
                  return (
                    <>
                      {renderItems(shown.slice(0, trailingStart), true)}
                      {waitingNode}
                      {renderItems(shown.slice(trailingStart), true)}
                    </>
                  );
                })()
              ) : (
                renderItems(shown)
              )}
              {line === "top" && (props.topTrailing || trailing) ? (
                <View layout={INLINE_ROW_LAYOUT}>
                  {props.topTrailing}
                  {trailing}
                </View>
              ) : null}
            </View>
            {isTitleLine && props.belowTitle ? props.belowTitle : null}
          </View>
        );
      })}
    </>
  );
}
