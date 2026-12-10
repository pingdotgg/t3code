import { Platform } from "nitro-ui-core";
import { msg } from "gt-i18n";
import { useState, type ReactNode } from "react";
import { type RefreshControl, Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

export const NOT_AVAILABLE_YET = msg("Not available yet");

/** A settings page body: grouped sections on the screen color, inset like the RN app. */
export function SettingsPage(props: {
  readonly children: ReactNode;
  readonly refreshControl?: RefreshControl;
}) {
  const theme = useTheme();
  return (
    <ScrollPage
      gap={28}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={16}
      background={theme.screen}
      {...(props.refreshControl === undefined ? {} : { refreshControl: props.refreshControl })}
    >
      {props.children}
    </ScrollPage>
  );
}

export function Note(props: { readonly children: string; readonly tone?: "danger" }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={14}
      color={props.tone === "danger" ? theme.danger : theme.secondary}
      numberOfLines={0}
      layout={{ paddingLeft: 4, paddingRight: 4 }}
    >
      {props.children}
    </Text>
  );
}

function RowBody(props: {
  readonly title: string;
  readonly description?: string;
  readonly disabled?: boolean;
  readonly trailing?: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        minHeight: 48,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text
          fontSize={17}
          color={props.disabled === true ? theme.tertiary : theme.foreground}
          numberOfLines={0}
        >
          {props.title}
        </Text>
        {props.description === undefined ? null : (
          <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
            {props.description}
          </Text>
        )}
      </View>
      {props.trailing}
    </View>
  );
}

/** One option of a single-choice section; the selected one carries a checkmark. */
export function ChoiceRow(props: {
  readonly title: string;
  readonly description?: string;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const body = (
    <RowBody
      title={props.title}
      {...(props.description === undefined ? {} : { description: props.description })}
      {...(props.disabled === undefined ? {} : { disabled: props.disabled })}
      trailing={
        props.selected ? <Icon name="checkmark" size={17} color={theme.primary} /> : undefined
      }
    />
  );
  return props.disabled === true ? body : <Pressable onPress={props.onPress}>{body}</Pressable>;
}

/**
 * alpha.17 has no UISwitch host, so this draws one; it only draws, the caller handles taps. It is
 * apps/mobile's ThemedSwitch: iOS 26's wide capsule on the theme's switch track. `classic` keeps
 * the earlier round green switch for the model picker, whose look is its own.
 */
export function SwitchGlyph(props: {
  readonly on: boolean;
  readonly disabled: boolean;
  readonly classic?: boolean;
}) {
  const theme = useTheme();
  const classic = props.classic === true || Platform.OS !== "ios";
  const width = classic ? 51 : 63;
  const height = classic ? 31 : 28;
  const thumbWidth = classic ? 27 : 39;
  const thumbHeight = classic ? 27 : 24;
  return (
    <View
      layout={{
        width,
        height,
        paddingLeft: 2,
        paddingRight: 2,
        justifyContent: "center",
        alignItems: props.on ? "flex-end" : "flex-start",
      }}
      style={{
        // UISwitch's off track is the system fill, not a border color.
        background: props.on
          ? props.classic === true
            ? theme.online
            : theme.switchActiveTrack
          : theme.appearance === "light"
            ? "rgba(120, 120, 128, 0.16)"
            : "rgba(120, 120, 128, 0.32)",
        cornerRadius: height / 2,
        opacity: props.disabled ? 0.5 : 1,
      }}
    >
      <View
        layout={{ width: thumbWidth, height: thumbHeight }}
        style={{ background: "#ffffff", cornerRadius: thumbHeight / 2 }}
      />
    </View>
  );
}

/** A tappable drawn switch, for rows whose body does something else on tap. */
export function Switch(props: {
  readonly value: boolean;
  readonly disabled?: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const disabled = props.disabled === true;
  const glyph = <SwitchGlyph on={props.value} disabled={disabled} />;
  return disabled ? (
    glyph
  ) : (
    <Pressable onPress={() => props.onChange(!props.value)}>{glyph}</Pressable>
  );
}

/**
 * A row with a drawn switch. `mixed` shows a tappable mixed-value pill unless disabled; `null`
 * without `mixed` stays disabled while a value is still loading.
 */
export function ToggleRow(props: {
  readonly title: string;
  readonly description?: string;
  readonly value: boolean | null;
  readonly mixed?: boolean;
  readonly disabled?: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [picked, setPicked] = useState(false);
  if (props.mixed === true) {
    const disabled = props.disabled === true;
    const pick = () => {
      const next = !picked;
      setPicked(next);
      props.onChange(next);
    };
    const pill = (
      <View
        layout={{
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 6,
          paddingBottom: 6,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{ background: theme.subtle, cornerRadius: 999, opacity: disabled ? 0.5 : 1 }}
      >
        <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
          {m(picked ? msg("Mixed · Set off") : msg("Mixed · Set on"))}
        </Text>
      </View>
    );
    const body = (
      <RowBody
        title={props.title}
        {...(props.description === undefined ? {} : { description: props.description })}
        disabled={disabled}
        trailing={pill}
      />
    );
    return disabled ? body : <Pressable onPress={pick}>{body}</Pressable>;
  }
  const on = props.value === true;
  const disabled = props.disabled === true || props.value === null;
  const body = (
    <RowBody
      title={props.title}
      {...(props.description === undefined ? {} : { description: props.description })}
      disabled={disabled}
      trailing={<SwitchGlyph on={on} disabled={disabled} />}
    />
  );
  return disabled ? body : <Pressable onPress={() => props.onChange(!on)}>{body}</Pressable>;
}

/**
 * A row for an action that changes or deletes something. alpha.17 has no alert host, so the first
 * tap arms it and the second runs it.
 */
export function ConfirmRow(props: {
  readonly icon: string;
  readonly title: string;
  readonly confirmTitle: string;
  readonly detail?: string;
  readonly disabled?: boolean;
  readonly destructive?: boolean;
  readonly onConfirm: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [armed, setArmed] = useState(false);
  const tint =
    props.disabled === true ? theme.tertiary : props.destructive ? theme.danger : theme.primary;
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        minHeight: 48,
        paddingLeft: 18,
        paddingRight: 18,
      }}
    >
      <Icon name={props.icon} size={22} color={tint} />
      <Text fontSize={17} color={tint} numberOfLines={0} layout={{ flex: 1 }}>
        {armed ? props.confirmTitle : props.title}
      </Text>
      {armed ? (
        <Pressable onPress={() => setArmed(false)}>
          <Text fontSize={15} color={theme.secondary}>
            {m(msg("Cancel"))}
          </Text>
        </Pressable>
      ) : props.detail === undefined ? null : (
        <Text fontSize={15} color={theme.secondary}>
          {props.detail}
        </Text>
      )}
    </View>
  );
  if (props.disabled === true) return content;
  return (
    <Pressable
      onPress={() => {
        if (!armed) {
          setArmed(true);
          return;
        }
        setArmed(false);
        props.onConfirm();
      }}
    >
      {content}
    </Pressable>
  );
}

/** A tinted action row; `busy` swaps its title for progress text and ignores taps. */
export function ActionRow(props: {
  readonly icon: string;
  readonly title: string;
  readonly busyTitle?: string;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const inert = props.disabled === true || props.busy === true;
  const tint = inert ? theme.tertiary : theme.primary;
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        minHeight: 48,
        paddingLeft: 18,
        paddingRight: 18,
      }}
    >
      <Icon name={props.icon} size={22} color={tint} />
      <Text fontSize={17} color={tint} numberOfLines={0} layout={{ flex: 1 }}>
        {props.busy === true ? (props.busyTitle ?? `${props.title}…`) : props.title}
      </Text>
    </View>
  );
  return inert ? content : <Pressable onPress={props.onPress}>{content}</Pressable>;
}

/** A labelled single-line field inside a grouped card. */
export function FieldRow(props: {
  readonly placeholder: string;
  readonly defaultValue: string;
  readonly multiline?: boolean;
  readonly onChange: (text: string) => void;
}) {
  return (
    <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 6, paddingBottom: 6 }}>
      <TextInput
        defaultValue={props.defaultValue}
        placeholder={props.placeholder}
        multiline={props.multiline === true}
        onTextChanged={(change) => props.onChange(change.text)}
        layout={props.multiline === true ? { minHeight: 96 } : { height: 44 }}
      />
    </View>
  );
}

/** Plain multi-line text inside a grouped card, for status and details. */
export function TextBlock(props: {
  readonly title?: string;
  readonly lines: ReadonlyArray<string | null | undefined>;
  readonly tone?: "danger";
}) {
  const theme = useTheme();
  const lines = props.lines.filter(
    (line): line is string => typeof line === "string" && line !== "",
  );
  return (
    <View layout={{ gap: 4, paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}>
      {props.title === undefined ? null : (
        <Text fontSize={17} color={theme.foreground} numberOfLines={0}>
          {props.title}
        </Text>
      )}
      {lines.length === 0 ? null : (
        <Text
          fontSize={14}
          color={props.tone === "danger" ? theme.danger : theme.secondary}
          numberOfLines={0}
          lineHeight={19}
        >
          {lines.join("\n")}
        </Text>
      )}
    </View>
  );
}
