import { Children, Fragment, isValidElement, type ReactNode } from "react";
import { type ColorValue, Text, View } from "nitro-ui-renderer";

import { Icon } from "./Icon.tsx";
import { Pressable } from "./Pressable.tsx";
import { useTheme } from "./theme.ts";

/** An inset grouped card, like the RN app's settings sections. Rows get hairlines between them. */
export function GroupedSection(props: {
  readonly title?: string;
  readonly footer?: string;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const rows = Children.toArray(props.children);
  return (
    <View layout={{ gap: 8 }}>
      {props.title === undefined ? null : (
        <Text fontSize={15} color={theme.secondary} layout={{ paddingLeft: 20 }}>
          {props.title}
        </Text>
      )}
      <View
        layout={{ overflow: "hidden" }}
        style={{ background: theme.groupedCardGradient, cornerRadius: 10 }}
      >
        {rows.map((row, index) => (
          // Children.toArray gives each row a stable key.
          <Fragment key={isValidElement(row) ? row.key : null}>
            {index === 0 ? null : (
              <View
                layout={{ height: 1, marginLeft: 56 }}
                style={{ background: theme.separator }}
              />
            )}
            {row}
          </Fragment>
        ))}
      </View>
      {props.footer === undefined ? null : (
        <Text
          fontSize={14}
          color={theme.secondary}
          numberOfLines={0}
          layout={{ paddingLeft: 20, paddingRight: 20 }}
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
  const disabled = props.disabled === true;
  const tint = disabled ? theme.tertiary : props.tint;
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        minHeight: 56,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 10,
        paddingBottom: 10,
      }}
      style={props.selected === true ? { background: theme.splitSelection } : undefined}
    >
      {props.icon === undefined ? null : (
        <Icon
          name={props.icon}
          size={22}
          color={disabled ? theme.tertiary : (props.iconColor ?? tint ?? theme.foreground)}
        />
      )}
      <View layout={{ flex: 1, gap: 2 }}>
        <Text
          fontSize={17}
          color={tint ?? theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
        >
          {props.title}
        </Text>
        {props.subtitle === undefined ? null : (
          <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
            {props.subtitle}
          </Text>
        )}
      </View>
      {props.detail === undefined ? null : (
        <Text fontSize={16} color={theme.secondary}>
          {props.detail}
        </Text>
      )}
      {props.accessory}
      {props.chevron === true ? (
        <Icon name="chevron.right" size={14} color={theme.tertiary} />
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
