import { Children, createContext, type ReactNode, useContext } from "react";
import { Platform } from "nitro-ui-core";
import { type ColorValue, Text, View } from "nitro-ui-renderer";

import { Icon } from "./Icon.tsx";
import { Pressable } from "./Pressable.tsx";
import { useTheme } from "./theme.ts";
import { rem, useTextRoles } from "./typography.ts";

const SidebarListContext = createContext(false);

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

export function GroupedRow(props: {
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
  if (sidebar) return <SidebarRow {...props} />;
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: rem(0.75),
        minHeight: rem(3.5),
        paddingLeft: rem(1),
        paddingRight: rem(1),
        paddingTop: rem(0.75),
        paddingBottom: rem(0.75),
      }}
      style={props.selected === true ? { background: theme.splitSelection } : undefined}
    >
      {props.icon === undefined ? null : (
        <Icon
          name={props.icon}
          size={22}
          color={disabled ? theme.tertiary : (props.iconColor ?? tint ?? theme.icon)}
        />
      )}
      <View layout={{ flex: 1, gap: 4 }}>
        <Text
          fontSize={size("body")}
          color={tint ?? theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
        >
          {props.title}
        </Text>
        {props.subtitle === undefined ? null : (
          <Text fontSize={size("footnote")} color={theme.muted} numberOfLines={2}>
            {props.subtitle}
          </Text>
        )}
      </View>
      {props.detail === undefined ? null : (
        <Text
          fontSize={size("footnote")}
          color={theme.muted}
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={{ maxWidth: "40%", flexShrink: 1 }}
        >
          {props.detail}
        </Text>
      )}
      {props.accessory}
      {props.chevron === true ? (
        <Icon name="chevron.right" size={16} color={theme.chevron} />
      ) : null}
    </View>
  );
  return props.onPress === undefined || disabled ? (
    content
  ) : (
    <Pressable onPress={props.onPress}>{content}</Pressable>
  );
}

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

const SIDEBAR_ROW_LAYOUT = {
  flexDirection: "row",
  alignItems: "center",
  gap: rem(0.75),
  minHeight: rem(3.5),
  paddingLeft: rem(1),
  paddingRight: rem(1),
  paddingTop: rem(0.75),
  paddingBottom: rem(0.75),
} as const;

// The RN app's sidebar SettingsRow: its value trails in the footnote style, no chevron, and the
// open page sits on the selected-thread color like a selected chat.
function SidebarRow(props: Parameters<typeof GroupedRow>[0]) {
  const theme = useTheme();
  const size = useTextRoles();
  const disabled = props.disabled === true;
  const tint = disabled ? theme.tertiary : props.tint;
  const content = (
    <View
      layout={SIDEBAR_ROW_LAYOUT}
      style={
        props.selected === true
          ? { background: theme.threadSelected, cornerRadius: rem(1) }
          : undefined
      }
    >
      {props.icon === undefined ? null : (
        <Icon
          name={props.icon}
          size={22}
          color={disabled ? theme.tertiary : (props.iconColor ?? tint ?? theme.icon)}
        />
      )}
      <View layout={{ flex: 1, gap: 4 }}>
        <Text
          fontSize={size("body")}
          color={tint ?? theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
        >
          {props.title}
        </Text>
        {props.subtitle === undefined ? null : (
          <Text fontSize={size("footnote")} color={theme.muted} numberOfLines={2}>
            {props.subtitle}
          </Text>
        )}
      </View>
      {props.detail === undefined ? null : (
        <Text
          fontSize={size("footnote")}
          color={theme.muted}
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={{ maxWidth: "40%", flexShrink: 1 }}
        >
          {props.detail}
        </Text>
      )}
      {props.accessory}
    </View>
  );
  return props.onPress === undefined || disabled ? (
    content
  ) : (
    <Pressable onPress={props.onPress} style={{ cornerRadius: rem(1) }}>
      {content}
    </Pressable>
  );
}
