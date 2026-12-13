import { msg } from "gt-react-native";
import type { TextStyle, ViewStyle } from "react-native";
import { m, type MessageResolver } from "../../i18n/messages";
import { ANDROID_SHAPE } from "../../lib/designTokens";
import type { MobileThemeVariables } from "../../lib/mobileTheme";
import type {
  ThreadRowIconSizing,
  ThreadRowIconSizingInput,
} from "./thread-list-v2-row-appearance";

const ANDROID_ROW_LEADING_GAP = 12;
const ANDROID_ROW_META_GAP = 8;
const ANDROID_ROW_LINE_GAP = 3;
const ANDROID_ROW_LEADING_ICON_SIZE = 20;
const ANDROID_ROW_META_ICON_SIZE = 16;

const ANDROID_TITLE_LINE_STYLE = { gap: ANDROID_ROW_LEADING_GAP } satisfies ViewStyle;
const ANDROID_METADATA_LINE_STYLE = {
  gap: ANDROID_ROW_META_GAP,
  marginTop: ANDROID_ROW_LINE_GAP,
} satisfies ViewStyle;
const ANDROID_TRAILING_CLUSTER_STYLE = { gap: ANDROID_ROW_META_GAP } satisfies ViewStyle;
const ANDROID_BELOW_TITLE_STYLE = { marginTop: ANDROID_ROW_LINE_GAP } satisfies ViewStyle;
const ANDROID_PREVIEW_LIST_STYLE = { gap: ANDROID_ROW_LINE_GAP } satisfies ViewStyle;

export const THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME = "";
export const THREAD_LIST_V2_FOLDER_ROW_CONTENT_CLASS_NAME = "pl-[37px] pr-3";
export const THREAD_LIST_V2_SIDEBAR_FOLDER_ROW_CONTENT_CLASS_NAME = "pl-[30px] pr-3";
export const THREAD_LIST_V2_ROW_CONTENT_STYLE = {
  paddingHorizontal: 12,
  paddingVertical: 9,
} satisfies ViewStyle;
export const THREAD_LIST_V2_PREVIEW_ROW_CONTENT_STYLE = {
  paddingHorizontal: 16,
  paddingVertical: 9,
} satisfies ViewStyle;
export const THREAD_LIST_V2_SLIM_ROW_CONTENT_STYLE = {
  ...THREAD_LIST_V2_ROW_CONTENT_STYLE,
  paddingVertical: 8,
  minHeight: 44,
  gap: ANDROID_ROW_LEADING_GAP,
} satisfies ViewStyle;
export const THREAD_LIST_V2_ROW_DIVIDER_CLASS_NAME: string | null = null;
export const THREAD_LIST_V2_ROW_STATUS_FONT_CLASS_NAME = "font-t3-medium";
export const THREAD_LIST_V2_ROW_DURATION_FONT_WEIGHT: TextStyle["fontWeight"] = "500";
export const THREAD_LIST_V2_SIDEBAR_ROW_STYLE = {
  borderRadius: ANDROID_SHAPE.large,
  paddingHorizontal: 12,
  paddingVertical: 9,
} satisfies ViewStyle;
export const THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE = {
  borderRadius: ANDROID_SHAPE.large,
  overflow: "hidden",
  marginHorizontal: 4,
  marginVertical: 2,
} satisfies ViewStyle;

export function getThreadListV2RowIconSizing(input: ThreadRowIconSizingInput): ThreadRowIconSizing {
  const iconScale = input.controlScale * input.fontScale;
  const metaIconSize = Math.round(ANDROID_ROW_META_ICON_SIZE * iconScale);
  return {
    projectIconSize: Math.round(ANDROID_ROW_LEADING_ICON_SIZE * iconScale),
    machineIconSize: metaIconSize,
    metaIconSize,
    statusIconSize: metaIconSize,
    providerIconSize: metaIconSize,
    earlierProviderIconSize: metaIconSize,
    trailingBadgeIconSize: metaIconSize,
    sectionChevronSize: metaIconSize,
    leadingGap: ANDROID_ROW_LEADING_GAP,
    titleLineStyle: ANDROID_TITLE_LINE_STYLE,
    metadataLineStyle: ANDROID_METADATA_LINE_STYLE,
    trailingClusterStyle: ANDROID_TRAILING_CLUSTER_STYLE,
    belowTitleStyle: ANDROID_BELOW_TITLE_STYLE,
    previewListStyle: ANDROID_PREVIEW_LIST_STYLE,
  };
}

export const THREAD_LIST_V2_GROUP_INSETS = {
  headingClassName: "pl-3",
  railClassName: "left-3",
  // Match the inset around each Android row so the chevron stays above the rail.
  marginLeft: THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE.marginHorizontal,
};

/** The group connector's opacity in light mode; dark mode uses 0.2 and 0.4. */
export const THREAD_LIST_V2_GROUP_RAIL_LIGHT_OPACITY = { idle: 0.3, active: 0.5 };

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
  const backgroundColor = theme[sidebarPane ? "--color-drawer" : "--color-screen"];
  const style: ViewStyle = {
    backgroundColor: selected ? selectedBackgroundColor : backgroundColor,
    borderRadius: ANDROID_SHAPE.large,
  };

  return {
    className: undefined,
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
    cardStyle: sidebarPane ? { ...style, ...THREAD_LIST_V2_SIDEBAR_ROW_STYLE } : style,
    swipeContainerStyle: THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE,
    swipeBackgroundColor: backgroundColor,
    providerIconSurfaceColor: selected ? selectedBackgroundColor : backgroundColor,
  };
}
