import { msg } from "gt-react-native";
import type { ViewStyle } from "react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { MobileThemeVariables } from "../../lib/mobileTheme";
import { flattenThemeColor, themeColorWithAlpha } from "../../lib/mobileTheme";

export const THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME = "min-h-14 justify-center px-3 py-2.5";
export const THREAD_LIST_V2_FOLDER_ROW_CONTENT_CLASS_NAME = "pl-[37px] pr-3";
export const THREAD_LIST_V2_SIDEBAR_FOLDER_ROW_CONTENT_CLASS_NAME = "pl-[30px] pr-3";
export const THREAD_LIST_V2_ROW_DIVIDERS = false;
export const THREAD_LIST_V2_SIDEBAR_ROW_STYLE = {
  borderRadius: 20,
  minHeight: 56,
  justifyContent: "center",
  paddingHorizontal: 12,
  paddingVertical: 10,
} satisfies ViewStyle;
export const THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE = {
  borderRadius: 20,
  overflow: "hidden",
  marginHorizontal: 8,
  marginVertical: 2,
} satisfies ViewStyle;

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

export function getThreadListV2NewBranchMenuTitle(branch: string, resolve: MessageResolver = m) {
  return resolve(msg`New thread on ${{ branch }}`);
}

export function getThreadListV2RowAppearance(
  theme: MobileThemeVariables,
  sidebarPane: boolean,
  selected: boolean,
  hasUnsentDraft = false,
) {
  const selectedBackgroundColor = theme["--color-thread-selected"];
  const backgroundColor = theme[sidebarPane ? "--color-drawer" : "--color-screen"];
  const rowBackgroundColor = selected
    ? selectedBackgroundColor
    : hasUnsentDraft
      ? flattenThemeColor(
          themeColorWithAlpha(theme["--color-warning-foreground"], 0.08),
          backgroundColor,
        )
      : backgroundColor;
  const style: ViewStyle = {
    backgroundColor: rowBackgroundColor,
    borderRadius: THREAD_LIST_V2_SIDEBAR_ROW_STYLE.borderRadius,
  };
  const swipeContainerStyle = THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE;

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
    swipeContainerStyle,
    swipeBackgroundColor: backgroundColor,
    providerIconSurfaceColor: rowBackgroundColor,
  };
}
