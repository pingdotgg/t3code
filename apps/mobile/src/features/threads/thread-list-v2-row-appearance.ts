import { msg } from "gt-react-native";
import { StyleSheet, type TextStyle, type ViewStyle } from "react-native";
import { m, type MessageResolver } from "../../i18n/messages";
import type { MobileThemeVariables } from "../../lib/mobileTheme";

export interface ThreadRowIconSizingInput {
  readonly titleFontSize: number;
  readonly metadataFontSize: number;
  readonly fontScale: number;
  readonly controlScale: number;
}

export interface ThreadRowIconSizing {
  readonly projectIconSize: number;
  readonly machineIconSize: number;
  readonly metaIconSize: number;
  readonly statusIconSize: number;
  readonly providerIconSize: number;
  readonly earlierProviderIconSize: number;
  readonly trailingBadgeIconSize: number;
  readonly sectionChevronSize: number;
  readonly leadingGap: number;
  readonly titleLineStyle: ViewStyle | undefined;
  readonly metadataLineStyle: ViewStyle | undefined;
  readonly trailingClusterStyle: ViewStyle | undefined;
  readonly belowTitleStyle: ViewStyle | undefined;
  readonly previewListStyle: ViewStyle | undefined;
}

export const THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME = "px-5 py-2.5";
export const THREAD_LIST_V2_ROW_CONTENT_STYLE: ViewStyle | undefined = undefined;
export const THREAD_LIST_V2_PREVIEW_ROW_CONTENT_STYLE: ViewStyle | undefined = undefined;
export const THREAD_LIST_V2_SLIM_ROW_CONTENT_STYLE: ViewStyle | undefined = undefined;
export const THREAD_LIST_V2_ROW_DIVIDER_CLASS_NAME: string | null = "ml-5 h-px bg-border-subtle";
export const THREAD_LIST_V2_ROW_STATUS_FONT_CLASS_NAME = "font-t3-bold";
export const THREAD_LIST_V2_ROW_DURATION_FONT_WEIGHT: TextStyle["fontWeight"] = "700";
export const THREAD_LIST_V2_FOLDER_ROW_CONTENT_CLASS_NAME = "pl-[45px] pr-5";
export const THREAD_LIST_V2_SIDEBAR_FOLDER_ROW_CONTENT_CLASS_NAME = "pl-[38px] pr-3";
export const THREAD_LIST_V2_SIDEBAR_ROW_STYLE = {
  borderRadius: 12,
  paddingHorizontal: 12,
  paddingVertical: 10,
} satisfies ViewStyle;
export const THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE = {
  borderRadius: 12,
  overflow: "hidden",
} satisfies ViewStyle;

export function getThreadListV2RowIconSizing(input: ThreadRowIconSizingInput): ThreadRowIconSizing {
  return {
    projectIconSize: input.titleFontSize * 1.25 * input.fontScale,
    machineIconSize: input.metadataFontSize * input.fontScale,
    metaIconSize: 12,
    statusIconSize: 13,
    providerIconSize: 14,
    earlierProviderIconSize: 12,
    trailingBadgeIconSize: 11,
    sectionChevronSize: 10,
    leadingGap: 8,
    titleLineStyle: undefined,
    metadataLineStyle: undefined,
    trailingClusterStyle: undefined,
    belowTitleStyle: undefined,
    previewListStyle: undefined,
  };
}

export const THREAD_LIST_V2_GROUP_INSETS = {
  headingClassName: "pl-5",
  railClassName: "left-5",
  marginLeft: 0,
};

/** The group connector's opacity in light mode; dark mode uses 0.2 and 0.4. */
export const THREAD_LIST_V2_GROUP_RAIL_LIGHT_OPACITY = { idle: 0.2, active: 0.4 };

export const selectedThreadRowColors = {
  foregroundClassName: "text-thread-selected-foreground",
  mutedForegroundClassName: "text-thread-selected-foreground-muted",
  iconTintClassName: "accent-thread-selected-foreground",
  mutedIconTintClassName: "accent-thread-selected-foreground-muted",
};

export function getThreadListV2NewBranchMenuTitle(_branch: string, resolve: MessageResolver = m) {
  return resolve(msg("New thread on branch"));
}

export function getThreadListV2RowAppearance(
  theme: MobileThemeVariables,
  sidebarPane: boolean,
  selected: boolean,
) {
  const selectedBackgroundColor = theme["--color-thread-selected"];
  const style: ViewStyle | undefined = sidebarPane
    ? {
        backgroundColor: selected ? selectedBackgroundColor : theme["--color-drawer"],
        borderRadius: THREAD_LIST_V2_SIDEBAR_ROW_STYLE.borderRadius,
        // Light themes pick a selected fill only a hair lighter than the drawer, so web draws an
        // inset ring around it; the same outline keeps the row visible in the split-view sidebar.
        ...(selected
          ? {
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme["--color-drawer-border"],
            }
          : {}),
      }
    : undefined;
  const swipeContainerStyle: ViewStyle | undefined = sidebarPane
    ? THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE
    : undefined;

  return {
    className: sidebarPane ? undefined : "bg-screen",
    interactionClassName: sidebarPane ? "bg-thread-hover" : "bg-row-hover",
    interactionOpacity: selected ? 0 : 1,
    foregroundClassName: sidebarPane ? "text-drawer-foreground" : "text-foreground",
    mutedForegroundClassName: sidebarPane
      ? "text-drawer-foreground-muted"
      : "text-foreground-muted",
    tertiaryForegroundClassName: sidebarPane
      ? "text-drawer-foreground-muted"
      : "text-foreground-tertiary",
    mutedIconTintClassName: sidebarPane
      ? "accent-drawer-foreground-muted"
      : "accent-foreground-muted",
    tertiaryIconTintClassName: sidebarPane
      ? "accent-drawer-foreground-muted"
      : "accent-foreground-tertiary",
    style,
    cardStyle: sidebarPane ? { ...style, ...THREAD_LIST_V2_SIDEBAR_ROW_STYLE } : undefined,
    swipeContainerStyle,
    swipeBackgroundColor: theme[sidebarPane ? "--color-drawer" : "--color-screen"],
    providerIconSurfaceColor: sidebarPane
      ? selected
        ? selectedBackgroundColor
        : theme["--color-drawer"]
      : theme["--color-screen"],
  };
}
