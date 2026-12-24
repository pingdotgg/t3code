import { Platform } from "nitro-ui-core";
import { useAtomValue } from "@effect/atom-react";
import { hasSettingTitle, settingsJumpAtom } from "@t3tools/client-runtime/mobile-settings-search";
import { type Msg, msg } from "gt-i18n";
import type { ScopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { plainTypedText } from "@t3tools/client-runtime/typed-text";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { type RefreshControl, Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SecureTextField } from "../../ui/SecureTextField.tsx";
import { alert } from "../../ui/uikit.ts";
import { rem } from "../../ui/typography.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";

export const NOT_AVAILABLE_YET = msg("Not available yet");

/** For ScrollPage: accepts the block with the setting the search opened the page for. */
export function useSettingsJump(): ((block: ReactNode) => boolean) | null {
  const jump = useAtomValue(settingsJumpAtom);
  return jump === null ? null : (block) => hasSettingTitle(block, jump.title);
}

/** Names what a component draws inside, which its page can't see when the search looks for it. */
export function SettingsJumpTarget(props: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return props.children;
}

/**
 * A settings page body: grouped sections inset like the RN app's, on its page color: the sheet on
 * iOS (beside the list in a split view, or pushed over it) and the screen color on Android.
 */
// apps/mobile's settings pages: gap-6 px-5 pt-4 at its 14 pt rem on iOS.
export const SETTINGS_SECTION_GAP = Platform.OS === "ios" ? rem(1.5) : 28;

export function SettingsPage(props: {
  readonly children: ReactNode;
  readonly refreshControl?: RefreshControl;
  /** See ScrollPage. */
  readonly lazy?: boolean;
  /** See ScrollPage. */
  readonly scrollTo?: { readonly key: string } | null;
  /** Space between children; 0 when each child is one row of a section that spaces itself. */
  readonly gap?: number;
}) {
  const theme = useTheme();
  const holdAtTop = useSettingsJump();
  return (
    <ScrollPage
      holdAtTop={holdAtTop}
      gap={props.gap ?? SETTINGS_SECTION_GAP}
      paddingTop={Platform.OS === "ios" ? rem(1) : 16}
      paddingBottom={24}
      paddingHorizontal={Platform.OS === "ios" ? rem(1.25) : 16}
      background={Platform.OS === "ios" ? theme.sheetSolid : theme.screen}
      lazy={props.lazy === true}
      scrollTo={props.scrollTo ?? null}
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
  readonly icon?: string;
  /** Drawn in the icon column for a mark that is no symbol, such as a logo. */
  readonly leading?: ReactNode;
  readonly title: string;
  readonly description?: string;
  readonly disabled?: boolean;
  /** Cuts the description off after one line. */
  readonly oneLine?: boolean;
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
      {props.leading}
      {props.icon === undefined ? null : (
        <Icon
          name={props.icon}
          size={22}
          color={props.disabled === true ? theme.tertiary : theme.iconMuted}
        />
      )}
      <View layout={{ flex: 1, gap: 2 }}>
        <Text
          fontSize={17}
          color={props.disabled === true ? theme.tertiary : theme.foreground}
          numberOfLines={0}
        >
          {props.title}
        </Text>
        {props.description === undefined ? null : (
          <Text fontSize={14} color={theme.muted} numberOfLines={props.oneLine === true ? 1 : 0}>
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
  readonly icon?: string;
  readonly leading?: ReactNode;
  readonly title: string;
  readonly description?: string;
  readonly selected: boolean;
  readonly disabled?: boolean;
  /** Drawn as disabled while it can still be pressed. */
  readonly dimmed?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const body = (
    <RowBody
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      leading={props.leading}
      title={props.title}
      {...(props.description === undefined ? {} : { description: props.description })}
      disabled={props.disabled === true || props.dimmed === true}
      trailing={
        props.selected ? <Icon name="checkmark" size={17} color={theme.primaryText} /> : undefined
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
  const m = useMessages();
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
      {/* A Nitro View takes no accessibility value, so clear text over the switch says it. */}
      <Text
        fontSize={12}
        numberOfLines={1}
        iosRenderer="label"
        color="#00000000"
        layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      >
        {props.on
          ? m(msg({ context: "state on one environment" })`On`)
          : m(msg({ context: "state on one environment" })`Off`)}
      </Text>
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

/** A row with a drawn switch. `null` is unknown, and cannot be changed unless it is `mixed`. */
export function ToggleRow(props: {
  readonly icon?: string;
  readonly title: string;
  readonly description?: string;
  readonly value: boolean | null;
  /** The environments differ, so the row says where and the first tap turns all of them on. */
  readonly mixed?: ScopedSwitch<Pick<MatrixEnvironment, "label">> | null;
  readonly disabled?: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const { mixed } = props;
  if (mixed) {
    return (
      <ScopedToggleRow
        {...(props.icon === undefined ? {} : { icon: props.icon })}
        title={props.title}
        {...(props.description === undefined ? {} : { description: props.description })}
        state={props.disabled === true ? { ...mixed, disabled: true } : mixed}
        pending={null}
        onChange={props.onChange}
      />
    );
  }
  const on = props.value === true;
  const disabled = props.disabled === true || props.value === null;
  const body = (
    <RowBody
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      title={props.title}
      {...(props.description === undefined ? {} : { description: props.description })}
      disabled={disabled}
      trailing={<SwitchGlyph on={on} disabled={disabled} />}
    />
  );
  return disabled ? body : <Pressable onPress={() => props.onChange(!on)}>{body}</Pressable>;
}

/** One switch for every environment in scope. Off while they differ, with a line that says where. */
export function ScopedToggleRow(props: {
  readonly icon?: string;
  readonly title: string;
  /**
   * What the setting is for, in one line; the state's own note replaces it. Longer text belongs in
   * the section's footer.
   */
  readonly description?: string;
  readonly state: ScopedSwitch;
  /** The value being saved, or saved and not reported back yet. */
  readonly pending: { readonly on: boolean; readonly busy: boolean } | null;
  readonly onChange: (on: boolean) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { title, state, pending } = props;
  const { details } = state;
  const on = pending?.on ?? state.value;
  const disabled = state.disabled || pending?.busy === true;
  const description = pending?.busy
    ? m(msg("Saving…"))
    : ((pending === null ? state.note : null) ?? props.description);
  const body = (
    <RowBody
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      title={title}
      {...(description === undefined ? {} : { description })}
      oneLine
      trailing={
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {details === null ? null : (
            <Pressable
              onPress={() => alert(title, details)}
              accessibilityTitle={m(msg`Details for ${{ setting: title }}`)}
              // The margins keep the 44 pt target from making the row taller.
              layout={{
                width: 32,
                height: 44,
                marginTop: -10,
                marginBottom: -10,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="info.circle" size={20} color={theme.iconMuted} />
            </Pressable>
          )}
          <SwitchGlyph on={on} disabled={disabled} />
        </View>
      }
    />
  );
  return disabled ? body : <Pressable onPress={() => props.onChange(!on)}>{body}</Pressable>;
}

/** One switch for every environment in scope. Off while they differ, with a line that says where. */
export function ScopedToggleRow(props: {
  readonly icon?: string;
  readonly title: string;
  /**
   * What the setting is for, in one line; the state's own note replaces it. Longer text belongs in
   * the section's footer.
   */
  readonly description?: string;
  readonly state: ScopedSwitch<MatrixEnvironment>;
  /** The value being saved, or saved and not reported back yet. */
  readonly pending: { readonly on: boolean; readonly busy: boolean } | null;
  readonly onChange: (on: boolean) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { title, state, pending } = props;
  const { details } = state;
  const on = pending?.on ?? state.value;
  const disabled = state.disabled || pending?.busy === true;
  const description = pending?.busy
    ? m(msg("Saving…"))
    : ((pending === null ? state.note : null) ?? props.description);
  const body = (
    <RowBody
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      title={title}
      {...(description === undefined ? {} : { description })}
      oneLine
      trailing={
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {details === null ? null : (
            <Pressable
              onPress={() => alert(title, details)}
              accessibilityTitle={m(msg`Details for ${{ setting: title }}`)}
              // The margins keep the 44 pt target from making the row taller.
              layout={{
                width: 32,
                height: 44,
                marginTop: -10,
                marginBottom: -10,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="info.circle" size={20} color={theme.iconMuted} />
            </Pressable>
          )}
          <SwitchGlyph on={on} disabled={disabled} />
        </View>
      }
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
  /** Runs on the first tap, for an action that must confirm exactly what was shown then. */
  readonly onArm?: () => void;
  readonly onConfirm: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [armed, setArmed] = useState(false);
  if (props.disabled === true && armed) setArmed(false);
  const iconTint =
    props.disabled === true ? theme.tertiary : props.destructive ? theme.danger : theme.icon;
  const textTint =
    props.disabled === true ? theme.tertiary : props.destructive ? theme.danger : theme.foreground;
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
      <Icon name={props.icon} size={22} color={iconTint} />
      <Text fontSize={17} color={textTint} numberOfLines={0} layout={{ flex: 1 }}>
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
          props.onArm?.();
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

/** An action row; `busy` swaps its title for progress text and ignores taps. */
export function ActionRow(props: {
  /** Left out where the other rows of the section have none. */
  readonly icon?: string;
  readonly title: string;
  readonly busyTitle?: string;
  readonly busy?: boolean;
  /** That the row's last action failed, in one line. */
  readonly problem?: string | undefined;
  /** What it does or how it went, in one line; `problem` replaces it. */
  readonly line?: string | undefined;
  /** Spins while busy, for what can take minutes. */
  readonly spinner?: boolean;
  readonly disabled?: boolean;
  readonly destructive?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const danger = props.destructive === true ? theme.danger : undefined;
  const inert = props.disabled === true || props.busy === true;
  const line = props.problem ?? props.line;
  const title = (
    <Text
      fontSize={17}
      color={inert ? theme.tertiary : (danger ?? theme.foreground)}
      numberOfLines={0}
      {...(line === undefined ? { layout: { flex: 1 } } : {})}
    >
      {props.busy === true ? (props.busyTitle ?? `${props.title}…`) : props.title}
    </Text>
  );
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
      {props.icon === undefined ? null : (
        <Icon name={props.icon} size={22} color={inert ? theme.tertiary : (danger ?? theme.icon)} />
      )}
      {line === undefined ? (
        title
      ) : (
        <View layout={{ flex: 1, gap: 2, paddingTop: 10, paddingBottom: 10 }}>
          {title}
          <Text
            fontSize={14}
            color={props.problem === undefined ? theme.muted : theme.danger}
            numberOfLines={1}
            ellipsizeMode="tail"
          >
            {line}
          </Text>
        </View>
      )}
      {props.spinner === true && props.busy === true ? <ActivityIndicator /> : null}
    </View>
  );
  return inert ? content : <Pressable onPress={props.onPress}>{content}</Pressable>;
}

/**
 * A text field as a row of a grouped card, with its label leading. The input is uncontrolled: give
 * the row a new key to replace its text.
 */
export function FieldRow(props: {
  readonly label?: string;
  readonly placeholder?: string;
  readonly defaultValue: string;
  readonly multiline?: boolean;
  readonly disabled?: boolean;
  /** For names, paths and addresses: the keyboard leaves the text as typed. */
  readonly verbatim?: boolean;
  /** Masks the text, with an eye to show it. */
  readonly secret?: boolean;
  /** The environment holds a value it doesn't send; typing replaces it. */
  readonly stored?: boolean;
  /** Puts the cursor here as the row appears. */
  readonly autoFocus?: boolean;
  /** Adds a remove button at the end of a row without a label, for one of a list of values. */
  readonly onRemove?: () => void;
  /** Asked before an edit applies. True leaves the input as it was: the owner handles the edit. */
  readonly takesEdit?: (previous: string, next: string) => boolean;
  readonly onChange: (text: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const focus = useRef<(() => void) | null>(null);
  const autoFocus = props.autoFocus === true;
  useLayoutEffect(() => {
    if (autoFocus) focus.current?.();
  }, [autoFocus]);
  const { label } = props;
  const multiline = props.multiline === true;
  const disabled = props.disabled === true;
  const placeholder =
    props.stored === true ? m(msg("Saved. Type to replace it.")) : (props.placeholder ?? "");
  const input =
    props.secret === true ? (
      <SecretInput
        value={props.defaultValue}
        placeholder={placeholder}
        disabled={disabled}
        onChange={props.onChange}
        onMount={(next) => {
          focus.current = next;
        }}
      />
    ) : (
      <TextInput
        ref={(view) => {
          focus.current = view === null ? null : () => void view.focus();
        }}
        defaultValue={props.defaultValue}
        placeholder={placeholder}
        multiline={multiline}
        verbatim={props.verbatim}
        onTextChanged={(change) => props.onChange(change.text)}
        {...(disabled || props.verbatim === true
          ? {
              onBeforeTextChange: (edit) =>
                disabled || props.takesEdit?.(edit.text, edit.proposedText) === true
                  ? edit.text
                  : plainTypedText(edit.text, edit.proposedText),
            }
          : {})}
        layout={multiline ? { minHeight: 96 } : { height: label === undefined ? 44 : 48 }}
        style={{ opacity: disabled ? 0.5 : 1 }}
      />
    );
  if (label === undefined) {
    return (
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 18,
          paddingRight: 18,
          paddingTop: 6,
          paddingBottom: 6,
        }}
      >
        <View layout={{ flex: 1 }}>{input}</View>
        {props.onRemove === undefined ? null : (
          <Pressable
            disabled={disabled}
            onPress={props.onRemove}
            layout={{ width: 32, height: 44, justifyContent: "center", alignItems: "flex-end" }}
          >
            <Icon name="xmark" size={15} color={theme.muted} />
          </Pressable>
        )}
      </View>
    );
  }
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", minHeight: 48, paddingRight: 18 }}>
      <Pressable
        disabled={disabled}
        onPress={() => focus.current?.()}
        layout={{
          width: 134,
          minHeight: 48,
          justifyContent: "center",
          paddingLeft: 18,
          paddingRight: 12,
          paddingTop: 6,
          paddingBottom: 6,
        }}
      >
        <Text fontSize={17} color={theme.foreground} numberOfLines={0}>
          {label}
        </Text>
      </Pressable>
      <View layout={{ flex: 1 }}>{input}</View>
    </View>
  );
}

const HIDDEN_VALUE = "••••••••";

/**
 * The native masked field starts empty, so a value typed before it was mounted (marked secret
 * afterwards, or its row was hidden) shows as dots in the placeholder. It stays until it's replaced,
 * or cleared with the button only such a value has.
 */
function SecretInput(props: {
  readonly value: string;
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly onChange: (text: string) => void;
  readonly onMount: (focus: (() => void) | null) => void;
}) {
  const theme = useTheme();
  const [typed, setTyped] = useState(false);
  return (
    <View layout={{ flexDirection: "row", alignItems: "center" }}>
      <View layout={{ flex: 1 }}>
        <SecureTextField
          placeholder={props.value === "" ? props.placeholder : HIDDEN_VALUE}
          editable={!props.disabled}
          onMount={(view) => props.onMount(view === null ? null : () => view.focusField())}
          onChangeText={(text) => {
            setTyped(true);
            props.onChange(text);
          }}
        />
      </View>
      {props.value === "" || typed ? null : (
        <Pressable
          disabled={props.disabled}
          onPress={() => props.onChange("")}
          layout={{ width: 32, height: 44, justifyContent: "center", alignItems: "center" }}
        >
          <Icon name="xmark" size={15} color={theme.muted} />
        </Pressable>
      )}
    </View>
  );
}

/** How something is doing, with a value at the end and one line under it. Tapping it shows more. */
export function StatusRow(props: {
  readonly title: string;
  readonly tone?: "danger";
  readonly value?: string | undefined;
  readonly line?: string | undefined;
  readonly lineTone?: "danger";
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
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
          color={props.tone === "danger" ? theme.danger : theme.foreground}
          numberOfLines={1}
        >
          {props.title}
        </Text>
        {props.line === undefined ? null : (
          <Text
            fontSize={14}
            color={props.lineTone === "danger" ? theme.danger : theme.muted}
            numberOfLines={1}
            ellipsizeMode="tail"
          >
            {props.line}
          </Text>
        )}
      </View>
      {props.value === undefined ? null : (
        <Text fontSize={15} color={theme.secondary} numberOfLines={1}>
          {props.value}
        </Text>
      )}
      {props.onPress === undefined ? null : (
        <Icon name="chevron.right" size={14} color={theme.tertiary} />
      )}
    </View>
  );
  return props.onPress === undefined ? (
    content
  ) : (
    <Pressable onPress={props.onPress}>{content}</Pressable>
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

/** A label, its value, and a chevron; tapping opens a picker or a menu laid over it. */
export function ValueRow(props: {
  readonly icon?: string;
  readonly label: string;
  readonly value: string;
  /** One line under the label, such as why the value has no effect. */
  readonly line?: string;
  /** Left out for a row that acts in place. */
  readonly chevron?: "down" | "right";
  readonly onPress?: () => void;
  readonly menu?: ReactNode;
  readonly disabled?: boolean;
  /** Lines the label up with the rows above that have an icon. */
  readonly indented?: boolean;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: props.icon === undefined ? 12 : 14,
        minHeight: 52,
        paddingLeft: props.indented === true ? 54 : 18,
        paddingRight: 18,
      }}
      style={{ opacity: disabled ? 0.5 : 1 }}
    >
      {props.icon === undefined ? null : (
        <Icon name={props.icon} size={22} color={theme.iconMuted} />
      )}
      {props.line === undefined ? (
        <Text fontSize={17} color={theme.foreground}>
          {props.label}
        </Text>
      ) : (
        <View layout={{ flexShrink: 1, gap: 2, paddingTop: 10, paddingBottom: 10 }}>
          <Text fontSize={17} color={theme.foreground} numberOfLines={1}>
            {props.label}
          </Text>
          <Text fontSize={14} color={theme.muted} numberOfLines={1} ellipsizeMode="tail">
            {props.line}
          </Text>
        </View>
      )}
      <Text
        fontSize={15}
        color={theme.secondary}
        numberOfLines={1}
        iosRenderer="label"
        textAlign="end"
        layout={{ flex: 1 }}
      >
        {props.value}
      </Text>
      {props.chevron === undefined ? null : (
        <Icon name={`chevron.${props.chevron}`} size={14} color={theme.tertiary} />
      )}
      {disabled ? null : props.menu}
    </View>
  );
  return props.onPress === undefined || disabled ? (
    content
  ) : (
    <Pressable onPress={props.onPress}>{content}</Pressable>
  );
}

/** One choice as a row with its value; the menu explains each option in its second line. */
export function ChoiceMenuRow<Id extends string>(props: {
  readonly label: string;
  readonly options: ReadonlyArray<{
    readonly id: Id;
    readonly title: string | Msg;
    readonly description: string | Msg;
  }>;
  readonly selected: Id;
  readonly disabled?: boolean;
  readonly onSelect: (id: Id) => void;
}) {
  const m = useMessages();
  const value = props.options.find(({ id }) => id === props.selected);
  return (
    <ValueRow
      label={props.label}
      value={value === undefined ? "" : m(value.title)}
      chevron="down"
      disabled={props.disabled === true}
      menu={
        <MenuOverlay
          accessibilityTitle={props.label}
          items={props.options.map((option) => ({
            id: option.id,
            title: m(option.title),
            subtitle: m(option.description),
            group: "",
            on: option.id === props.selected,
          }))}
          onSelect={(chosen) => {
            const option = props.options.find(({ id }) => id === chosen);
            if (option) props.onSelect(option.id);
          }}
        />
      }
    />
  );
}
