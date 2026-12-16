import { Children, createContext, memo, type ReactNode, useContext } from "react";
import { Platform } from "nitro-ui-core";
import { type ColorValue, Text, View } from "nitro-ui-renderer";

import { Icon } from "./Icon.tsx";
import { Pressable } from "./Pressable.tsx";
import { useTheme } from "./theme.ts";
import { rem, useSystemFontScale, useTextRoles } from "./typography.ts";

const SidebarListContext = createContext(false);

const GROUPED_ROW_LAYOUT = {
  flexDirection: "row",
  alignItems: "center",
  gap: rem(0.75),
  minHeight: rem(3.5),
  paddingLeft: rem(1),
  paddingRight: rem(1),
  paddingTop: rem(0.75),
  paddingBottom: rem(0.75),
} as const;
const TITLE_COLUMN_LAYOUT = { flex: 1, gap: 4 } as const;
const SINGLE_LINE_TITLE = { numberOfLines: 1, iosRenderer: "core-text" } as const;
const WRAPPING_TITLE = { numberOfLines: 0, iosRenderer: "label" } as const;
const FLEX_ONE_LAYOUT = { flex: 1 } as const;
const DETAIL_LAYOUT = { maxWidth: "40%", flexShrink: 1 } as const;
const SIDEBAR_PRESSABLE_STYLE = { cornerRadius: rem(1) } as const;

/**
 * Lays the grouped sections and rows inside out as a split view's sidebar list, like the RN app's
 * and the system Settings app's: plain rows on the sidebar, the open page as a rounded highlight.
 */
export function SidebarList(props: { readonly children: ReactNode }) {
  return <SidebarListContext.Provider value={true}>{props.children}</SidebarListContext.Provider>;
}

/** An inset grouped card, like the RN app's ListSection: a footnote title over plain rows. */
export function GroupedSection(props: {
  readonly title?: string;
  readonly footer?: string;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const size = useTextRoles();
  const sidebar = useContext(SidebarListContext);
  const rows = Children.toArray(props.children);
  if (sidebar) {
    return (
      <View layout={{ gap: rem(0.25) }}>
        {props.title === undefined ? null : (
          <Text
            fontSize={size("footnote")}
            fontWeight="medium"
            color={theme.muted}
            layout={{ paddingLeft: rem(0.5) }}
          >
            {props.title}
          </Text>
        )}
        <View>{rows}</View>
        {props.footer === undefined ? null : (
          <Text
            fontSize={size("footnote")}
            color={theme.muted}
            numberOfLines={0}
            layout={{ paddingLeft: rem(0.5), paddingRight: rem(0.5) }}
          >
            {props.footer}
          </Text>
        )}
      </View>
    );
  }
  return (
    <View layout={{ gap: rem(0.5) }}>
      {props.title === undefined ? null : (
        <Text
          fontSize={size("footnote")}
          fontWeight="medium"
          color={theme.muted}
          layout={{ paddingLeft: Platform.OS === "android" ? 16 : rem(0.5) }}
        >
          {props.title}
        </Text>
      )}
      <View
        layout={{ overflow: "hidden" }}
        style={{
          background: theme.groupedCard,
          cornerRadius: Platform.OS === "android" ? 28 : 24,
        }}
      >
        {rows}
      </View>
      {props.footer === undefined ? null : (
        <Text
          fontSize={size("footnote")}
          color={theme.muted}
          numberOfLines={0}
          layout={{ paddingLeft: rem(1), paddingRight: rem(1) }}
        >
          {props.footer}
        </Text>
      )}
    </View>
  );
}

export const GroupedRow = memo(function GroupedRow(props: {
  readonly icon?: string;
  readonly iconColor?: ColorValue;
  readonly title: string;
  readonly subtitle?: string;
  readonly detail?: string;
  readonly chevron?: boolean;
  readonly tint?: ColorValue;
  readonly accessory?: ReactNode;
  /** Highlights the row when selected in an expanded split sidebar. */
  readonly selected?: boolean;
  /** Dims the row and ignores presses. */
  readonly disabled?: boolean;
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const size = useTextRoles();
  const sidebar = useContext(SidebarListContext);
  const disabled = props.disabled === true;
  const tint = disabled ? theme.tertiary : props.tint;
  const fontScale = useSystemFontScale();
  const stackDetail = fontScale >= 1.5;
  const rowStyle = props.selected
    ? sidebar
      ? { ...SIDEBAR_PRESSABLE_STYLE, background: theme.threadSelected }
      : { background: theme.splitSelection }
    : undefined;
  const wrap = fontScale > 1;
  const hasColumn = props.subtitle !== undefined || (stackDetail && props.detail !== undefined);
  // Nitro fixes the iOS renderer at mount. Remount only the title when it starts or stops wrapping.
  const title = (
    <Text
      key={wrap ? "wrap" : "single"}
      fontSize={size("body")}
      color={tint ?? theme.foreground}
      layout={hasColumn ? undefined : FLEX_ONE_LAYOUT}
      {...(wrap ? WRAPPING_TITLE : SINGLE_LINE_TITLE)}
    >
      {props.title}
    </Text>
  );
  const children = (
    <>
      {props.icon === undefined ? null : (
        <Icon
          name={props.icon}
          size={22}
          color={disabled ? theme.tertiary : (props.iconColor ?? tint ?? theme.icon)}
        />
      )}
      {hasColumn ? (
        <View layout={TITLE_COLUMN_LAYOUT}>
          {title}
          {props.subtitle === undefined ? null : (
            <Text fontSize={size("footnote")} color={theme.muted} numberOfLines={wrap ? 0 : 2}>
              {props.subtitle}
            </Text>
          )}
          {!stackDetail || props.detail === undefined ? null : (
            <Text fontSize={size("footnote")} color={theme.muted}>
              {props.detail}
            </Text>
          )}
        </View>
      ) : (
        title
      )}
      {stackDetail || props.detail === undefined ? null : (
        <Text
          fontSize={size("footnote")}
          color={theme.muted}
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={DETAIL_LAYOUT}
        >
          {props.detail}
        </Text>
      )}
      {props.accessory}
      {!sidebar && props.chevron === true ? (
        <Icon name="chevron.right" size={16} color={theme.chevron} />
      ) : null}
    </>
  );
  return props.onPress === undefined || disabled ? (
    <View layout={GROUPED_ROW_LAYOUT} style={rowStyle}>
      {children}
    </View>
  ) : (
    <Pressable
      onPress={props.onPress}
      layout={GROUPED_ROW_LAYOUT}
      style={rowStyle ?? (sidebar ? SIDEBAR_PRESSABLE_STYLE : undefined)}
    >
      {children}
    </Pressable>
  );
});

/** A large-title screen header for tab roots, which hide the native bar like the RN app. */
export function LargeTitle(props: { readonly title: string; readonly topInset: number }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={30}
      fontWeight="bold"
      color={theme.foreground}
      layout={{
        paddingTop: props.topInset + 12,
        paddingLeft: 20,
        paddingRight: 20,
        paddingBottom: 8,
      }}
    >
      {props.title}
    </Text>
  );
}
