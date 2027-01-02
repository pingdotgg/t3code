import {
  Children,
  createContext,
  Fragment,
  isValidElement,
  memo,
  type ReactNode,
  useContext,
} from "react";
import { Platform } from "nitro-ui-core";
import { type ColorValue, Text, View } from "nitro-ui-renderer";
import { msg } from "gt-i18n";

import { useMessages } from "../i18n/messages.ts";
import { Icon } from "./Icon.tsx";
import { AccessibilityTitle, Pressable } from "./Pressable.tsx";
import { useTheme } from "./theme.ts";
import { rem, useTextRoles } from "./typography.ts";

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
  /** Explains the section, or why its rows are locked. */
  readonly footer?: string;
  /** What is wrong with the section's values, above the footer. */
  readonly problem?: string | undefined;
  /** Draws a hairline between rows, for forms. */
  readonly separated?: boolean;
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
        {props.separated === true
          ? rows.map((row, index) => (
              <Fragment key={isValidElement(row) ? row.key : index}>
                {index > 0 ? (
                  // iOS layout snaps to whole points, so a thinner line can round to nothing.
                  <View
                    layout={{ height: 1, marginLeft: 18 }}
                    style={{ background: theme.separator }}
                  />
                ) : null}
                {row}
              </Fragment>
            ))
          : rows}
      </View>
      {props.problem === undefined ? null : (
        <Text
          fontSize={size("footnote")}
          color={theme.danger}
          numberOfLines={0}
          layout={{ paddingLeft: rem(1), paddingRight: rem(1) }}
        >
          {props.problem}
        </Text>
      )}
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
  /** Drawn in the icon column, for marks a symbol can't express. */
  readonly leading?: ReactNode;
  readonly iconColor?: ColorValue;
  readonly title: string;
  readonly subtitle?: string;
  /** Lines the subtitle may take, 2 by default; 0 shows all of it. */
  readonly subtitleLines?: number;
  readonly subtitleColor?: ColorValue;
  readonly detail?: string;
  readonly detailColor?: ColorValue;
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
  const rowStyle = props.selected === true ? { background: theme.splitSelection } : undefined;
  const children = (
    <>
      {props.leading}
      {props.icon === undefined ? null : (
        <Icon
          name={props.icon}
          size={22}
          color={disabled ? theme.tertiary : (props.iconColor ?? tint ?? theme.icon)}
        />
      )}
      {props.subtitle === undefined ? (
        <Text
          fontSize={size("body")}
          color={tint ?? theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
          layout={FLEX_ONE_LAYOUT}
        >
          {props.title}
        </Text>
      ) : (
        <View layout={TITLE_COLUMN_LAYOUT}>
          <Text
            fontSize={size("body")}
            color={tint ?? theme.foreground}
            numberOfLines={1}
            iosRenderer="core-text"
          >
            {props.title}
          </Text>
          <Text
            fontSize={size("footnote")}
            color={props.subtitleColor ?? theme.muted}
            numberOfLines={props.subtitleLines ?? 2}
            ellipsizeMode="tail"
          >
            {props.subtitle}
          </Text>
        </View>
      )}
      {props.detail === undefined ? null : (
        <Text
          fontSize={size("footnote")}
          color={props.detailColor ?? theme.muted}
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={DETAIL_LAYOUT}
        >
          {props.detail}
        </Text>
      )}
      {props.accessory}
      {props.chevron === true ? (
        <Icon name="chevron.right" size={16} color={theme.chevron} />
      ) : null}
    </>
  );
  return props.onPress === undefined || disabled ? (
    <View layout={GROUPED_ROW_LAYOUT} style={rowStyle}>
      {children}
    </View>
  ) : (
    <Pressable onPress={props.onPress} layout={GROUPED_ROW_LAYOUT} style={rowStyle}>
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

// The RN app's sidebar SettingsRow: its value trails in the footnote style, no chevron, and the
// open page sits on the selected-thread color like a selected chat.
function SidebarRow(props: Parameters<typeof GroupedRow>[0]) {
  const theme = useTheme();
  const size = useTextRoles();
  const m = useMessages();
  const label = [props.title, props.subtitle, props.detail].filter(Boolean).join(", ");
  const disabled = props.disabled === true;
  const tint = disabled ? theme.tertiary : props.tint;
  const selectedStyle =
    props.selected === true
      ? { background: theme.threadSelected, cornerRadius: rem(1) }
      : undefined;
  const children = (
    <>
      {props.icon === undefined ? null : (
        <Icon
          name={props.icon}
          size={22}
          color={disabled ? theme.tertiary : (props.iconColor ?? tint ?? theme.icon)}
        />
      )}
      {props.subtitle === undefined ? (
        <Text
          fontSize={size("body")}
          color={tint ?? theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
          layout={FLEX_ONE_LAYOUT}
        >
          {props.title}
        </Text>
      ) : (
        <View layout={TITLE_COLUMN_LAYOUT}>
          <Text
            fontSize={size("body")}
            color={tint ?? theme.foreground}
            numberOfLines={1}
            iosRenderer="core-text"
          >
            {props.title}
          </Text>
          <Text fontSize={size("footnote")} color={theme.muted} numberOfLines={2}>
            {props.subtitle}
          </Text>
        </View>
      )}
      {props.detail === undefined ? null : (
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
      {props.selected === true ? (
        <AccessibilityTitle title={m(msg`${{ title: label }} (selected)`)} />
      ) : null}
    </>
  );
  return props.onPress === undefined || disabled ? (
    <View layout={GROUPED_ROW_LAYOUT} style={selectedStyle}>
      {children}
    </View>
  ) : (
    <Pressable
      onPress={props.onPress}
      layout={GROUPED_ROW_LAYOUT}
      style={selectedStyle ?? SIDEBAR_PRESSABLE_STYLE}
    >
      {children}
    </Pressable>
  );
}
