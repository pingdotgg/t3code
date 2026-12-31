import { Platform } from "nitro-ui-core";
import { msg, type Msg } from "gt-i18n";
import type { ScopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { plainTypedText } from "@t3tools/client-runtime/typed-text";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { type RefreshControl, Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useSlow } from "../../lib/useSlow.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuChevron, MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SecureTextField } from "../../ui/SecureTextField.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert, prompt } from "../../ui/uikit.ts";

export const NOT_AVAILABLE_YET = msg("Not available yet");
const NO_MENU_ITEMS: [] = [];
const NOOP_SELECT = () => {};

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
  return (
    <ScrollPage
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
  /** Spins in the icon's place, which keeps its size. */
  readonly busy?: boolean;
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
      {props.icon === undefined ? null : props.busy === true ? (
        <ActivityIndicator layout={{ width: 22, height: 22 }} />
      ) : (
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

/** Marks a row of a list where several can be picked. */
export function PickedCircle(props: { readonly picked: boolean; readonly dimmed?: boolean }) {
  const theme = useTheme();
  return (
    <Icon
      name={props.picked ? "checkmark.circle.fill" : "circle"}
      size={20}
      color={
        props.dimmed === true ? theme.tertiary : props.picked ? theme.primaryText : theme.iconMuted
      }
    />
  );
}

/**
 * One option of a list on the page. Picking one shows a checkmark, picking several (`multiple`)
 * circles. A short fixed choice is a `ChoiceMenuRow` instead.
 */
export function ChoiceRow(props: {
  readonly icon?: string;
  readonly leading?: ReactNode;
  readonly title: string;
  readonly description?: string;
  readonly selected: boolean;
  readonly disabled?: boolean;
  /** Drawn as disabled while it can still be pressed. */
  readonly dimmed?: boolean;
  readonly multiple?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const dimmed = props.disabled === true || props.dimmed === true;
  const body = (
    <RowBody
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      leading={props.leading}
      title={props.title}
      {...(props.description === undefined ? {} : { description: props.description })}
      disabled={dimmed}
      trailing={
        props.multiple === true ? (
          <PickedCircle picked={props.selected} dimmed={dimmed} />
        ) : props.selected ? (
          <Icon name="checkmark" size={17} color={theme.primaryText} />
        ) : undefined
      }
    />
  );
  return props.disabled === true ? body : <Pressable onPress={props.onPress}>{body}</Pressable>;
}

/** A row with a switch. `null` reads as mixed or unknown. */
export function ToggleRow(props: {
  readonly icon?: string;
  readonly title: string;
  readonly description?: string;
  readonly value: boolean | null;
  readonly disabled?: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const on = props.value === true;
  const disabled = props.disabled === true || props.value === null;
  const body = (
    <RowBody
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      title={props.title}
      {...(props.description === undefined ? {} : { description: props.description })}
      disabled={disabled}
      trailing={
        <Switch
          inRow
          value={on}
          disabled={disabled}
          accessibilityTitle={props.title}
          onChange={props.onChange}
        />
      }
    />
  );
  // Always a Pressable: swapping it out would redraw the row, and the switch could not animate.
  return (
    <Pressable disabled={disabled} onPress={() => props.onChange(!on)}>
      {body}
    </Pressable>
  );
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
  /**
   * `state` already has the new value. The row keeps its look, ignores taps, and swaps its icon for
   * a spinner when this takes long.
   */
  readonly saving: boolean;
  readonly onChange: (on: boolean) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { title, state, saving } = props;
  const { details } = state;
  const description = state.note ?? props.description;
  const slow = useSlow(saving);
  const body = (
    <RowBody
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      busy={slow}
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
          <Switch
            inRow
            value={state.value}
            disabled={state.disabled}
            saving={saving}
            accessibilityTitle={title}
            onChange={props.onChange}
          />
        </View>
      }
    />
  );
  // Always a Pressable: swapping it out would redraw the row.
  return (
    <Pressable disabled={state.disabled || saving} onPress={() => props.onChange(!state.value)}>
      {body}
    </Pressable>
  );
}

/** A row's number between minus and plus. Tapping the number asks for an exact one. */
export function StepperField(props: {
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  /** The value as shown, with its unit. */
  readonly label: string;
  readonly promptTitle: string;
  readonly disabled: boolean;
  readonly onValueChange: (value: number) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const step = props.step ?? 1;
  const commit = (value: number) => {
    const next = Math.max(props.min, Math.min(props.max, Math.round(value)));
    if (!props.disabled && next !== props.value) props.onValueChange(next);
  };
  const enter = async () => {
    if (props.disabled) return;
    const raw = await prompt({
      title: props.promptTitle,
      initialValue: String(props.value),
      confirmText: m(msg("Save")),
    });
    const parsed = Number(raw?.trim() || Number.NaN);
    if (Number.isFinite(parsed)) commit(parsed);
  };
  // Nitro views have no accessible name of their own. The native overlay carries it.
  const overlay = (name: string, onPress: () => void) =>
    props.disabled ? null : (
      <MenuOverlay
        items={NO_MENU_ITEMS}
        onSelect={NOOP_SELECT}
        accessibilityTitle={name}
        onPress={onPress}
      />
    );
  const button = (icon: "minus" | "plus", name: string, amount: number, enabled: boolean) => (
    <View
      layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
      style={{
        background: theme.subtle,
        cornerRadius: 16,
        opacity: enabled && !props.disabled ? 1 : 0.4,
      }}
    >
      <Icon name={icon} size={14} color={theme.foreground} />
      {enabled ? overlay(name, () => commit(props.value + amount)) : null}
    </View>
  );
  const label = props.promptTitle;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      {button("minus", m(msg`Decrease ${{ label }}`), -step, props.value > props.min)}
      <View
        layout={{
          minWidth: 72,
          height: 32,
          paddingLeft: 10,
          paddingRight: 10,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{ background: theme.subtle, cornerRadius: 10, opacity: props.disabled ? 0.5 : 1 }}
      >
        <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
          {props.label}
        </Text>
        {overlay(`${label}, ${props.label}`, () => void enter())}
      </View>
      {button("plus", m(msg`Increase ${{ label }}`), step, props.value < props.max)}
    </View>
  );
}

/** A row that ends in a control of its own. */
export function ControlRow(props: {
  readonly title: string;
  readonly disabled?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <RowBody
      title={props.title}
      {...(props.disabled === undefined ? {} : { disabled: props.disabled })}
      trailing={props.children}
    />
  );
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
  readonly icon: string;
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
  /** Left out when something laid over the row takes the tap, such as a menu. */
  readonly onPress?: () => void;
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
      <Icon name={props.icon} size={22} color={inert ? theme.tertiary : (danger ?? theme.icon)} />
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
  return inert || props.onPress === undefined ? (
    content
  ) : (
    <Pressable onPress={props.onPress}>{content}</Pressable>
  );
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
  /** Lines a row with a label up with `GroupedRow`s in the same card. */
  readonly grouped?: boolean;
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
  const body = useTextRoles()("body");
  const side = props.grouped === true ? rem(1) : 18;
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
        {...(props.grouped === true ? { fontSize: body } : {})}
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
          paddingTop: multiline ? 12 : 6,
          paddingBottom: multiline ? 12 : 6,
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
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: props.grouped === true ? rem(3.5) : 48,
        paddingRight: side,
      }}
    >
      <Pressable
        disabled={disabled}
        onPress={() => focus.current?.()}
        layout={{
          width: 134,
          minHeight: 48,
          justifyContent: "center",
          paddingLeft: side,
          paddingRight: 12,
          paddingTop: 6,
          paddingBottom: 6,
        }}
      >
        <Text
          fontSize={props.grouped === true ? body : 17}
          color={theme.foreground}
          numberOfLines={0}
        >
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
  /** Right before the title, such as a status dot. */
  readonly mark?: ReactNode;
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
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 9 }}>
          {props.mark}
          <Text
            fontSize={17}
            color={props.tone === "danger" ? theme.danger : theme.foreground}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
          >
            {props.title}
          </Text>
        </View>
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
  readonly chevron?: "menu" | "right";
  readonly onPress?: () => void;
  readonly menu?: ReactNode;
  readonly disabled?: boolean;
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
        paddingLeft: 18,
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
      {props.chevron === "menu" ? (
        <MenuChevron />
      ) : props.chevron === undefined ? null : (
        <Icon name="chevron.right" size={14} color={theme.chevron} />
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

/** A short fixed choice as a row with its value; the menu explains each option in a second line. */
export function ChoiceMenuRow<Id extends string>(props: {
  readonly icon?: string;
  readonly label: string;
  readonly options: ReadonlyArray<{
    readonly id: Id;
    readonly title: string | Msg;
    readonly description?: string | Msg;
    /** Why it cannot be picked, in place of its description. */
    readonly denied?: string | undefined;
  }>;
  /** `null` when no option applies; the row then shows `unselected`. */
  readonly selected: Id | null;
  readonly unselected?: string;
  readonly disabled?: boolean;
  /** Also called for the current option: a project that inherits a value can pick it to keep it. */
  readonly onSelect: (id: Id) => void;
}) {
  const m = useMessages();
  const value = props.options.find(({ id }) => id === props.selected);
  return (
    <ValueRow
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      label={props.label}
      value={value === undefined ? (props.unselected ?? "") : m(value.title)}
      chevron="menu"
      disabled={props.disabled === true}
      menu={
        <MenuOverlay
          accessibilityTitle={props.label}
          items={props.options.map((option) => ({
            id: option.id,
            title: m(option.title),
            subtitle:
              option.denied ?? (option.description === undefined ? "" : m(option.description)),
            disabled: option.denied !== undefined,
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
