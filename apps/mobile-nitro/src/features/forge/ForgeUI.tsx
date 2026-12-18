import { msg } from "gt-i18n";
import { type ReactNode, type Ref, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { LiquidGlassView } from "nitro-ui-glass";
import { Text, TextInput, type TextInputProps, type TextInputRef, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

/** One row of mutually exclusive filter chips. */
export function FilterChips<Value extends string>(props: {
  readonly options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly selected: Value;
  readonly onSelect: (value: Value) => void;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {props.options.map((option) => {
        const on = option.value === props.selected;
        return (
          <Pressable
            key={option.value}
            onPress={() => props.onSelect(option.value)}
            layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
            style={{ background: on ? theme.foreground : theme.groupedCard, cornerRadius: 15 }}
          >
            <Text fontSize={14} fontWeight="semibold" color={on ? theme.screen : theme.foreground}>
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Badge(props: {
  readonly icon: string;
  readonly label: string;
  readonly color: string;
}) {
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
      <Icon name={props.icon} size={12} color={props.color} />
      <Text fontSize={12} fontWeight="semibold" color={props.color}>
        {props.label}
      </Text>
    </View>
  );
}

/** A filled pill for a pull request or issue state. */
export function StatePill(props: {
  readonly icon: string;
  readonly label: string;
  readonly color: string;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
        gap: 5,
        paddingLeft: 10,
        paddingRight: 12,
        paddingTop: 5,
        paddingBottom: 5,
      }}
      style={{ background: props.color, cornerRadius: 14 }}
    >
      <Icon name={props.icon} size={14} color={theme.primaryForeground} />
      <Text fontSize={14} fontWeight="semibold" color={theme.primaryForeground}>
        {props.label}
      </Text>
    </View>
  );
}

/** Label names on a tinted pill; colors are the host's six-digit hex when it sends one. */
export function LabelPills(props: {
  readonly labels: ReadonlyArray<{ readonly name: string; readonly color: string | null }>;
  readonly limit?: number;
}) {
  const theme = useTheme();
  const shown = props.limit === undefined ? props.labels : props.labels.slice(0, props.limit);
  if (shown.length === 0) return null;
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {shown.map((label) => {
        const color = labelColor(label.color);
        return (
          <View
            key={label.name}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingLeft: 8,
              paddingRight: 8,
              paddingTop: 2,
              paddingBottom: 2,
            }}
            style={{ background: color ? `${color}24` : theme.groupedCard, cornerRadius: 10 }}
          >
            {color ? (
              <View
                layout={{ width: 6, height: 6 }}
                style={{ background: color, cornerRadius: 3 }}
              />
            ) : null}
            <Text fontSize={12} color={theme.secondary} numberOfLines={1} iosRenderer="label">
              {label.name}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

export function labelColor(color: string | null) {
  const hex = color?.replace(/^#/, "");
  return hex && /^[\da-f]{6}$/i.test(hex) ? `#${hex}` : null;
}

/** A centred message for empty, loading and failed lists. */
export function ListMessage(props: {
  readonly icon: string;
  readonly title: string;
  readonly detail?: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{ paddingTop: 96, paddingLeft: 32, paddingRight: 32, alignItems: "center", gap: 8 }}
    >
      <Icon name={props.icon} size={32} color={theme.tertiary} />
      <Text fontSize={17} fontWeight="semibold" color={theme.foreground} layout={{ marginTop: 8 }}>
        {props.title}
      </Text>
      {props.detail ? (
        <Text fontSize={15} color={theme.secondary} numberOfLines={0} textAlign="center">
          {props.detail}
        </Text>
      ) : null}
      {props.actionLabel !== undefined && props.onAction !== undefined ? (
        <TextButton label={props.actionLabel} onPress={props.onAction} color={theme.primaryText} />
      ) : null}
    </View>
  );
}

/** A full-width text button, for "Load more" and the like. */
export function TextButton(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly busy?: boolean;
  readonly color?: string;
}) {
  const m = useMessages();
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.busy === true}
      layout={{ alignItems: "center", paddingTop: 14, paddingBottom: 14 }}
    >
      <Text
        fontSize={15}
        fontWeight="semibold"
        color={
          props.busy === true ? theme.tertiary : (props.color ?? theme.secondaryButtonForeground)
        }
      >
        {props.busy === true ? m(msg("Loading…")) : props.label}
      </Text>
    </Pressable>
  );
}

const COMPOSER_MIN_HEIGHT = 52;
const SEND_SIZE = 40;

/**
 * A glass comment box pinned to the screen's bottom; inside a `KeyboardInset` it rides the
 * keyboard. `onSend` resolves to an error message, or null once the comment is posted.
 */
export function CommentComposer(props: {
  readonly placeholder: string;
  /** Defaults to the bottom safe area. */
  readonly bottomInset?: number;
  readonly onSend: (body: string) => Promise<string | null>;
}) {
  const input = useRef<TextInputRef>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSend = draft.trim() !== "" && !sending;

  const send = () => {
    if (!canSend) return;
    const body = draft;
    setSending(true);
    setError(null);
    void props.onSend(body).then((failure) => {
      setSending(false);
      if (failure !== null) {
        setError(failure);
        return;
      }
      setDraft("");
      input.current?.setText("");
      input.current?.blur();
    });
  };

  return (
    <CommentComposerSurface
      placeholder={props.placeholder}
      bottomInset={props.bottomInset}
      input={input}
      draft={draft}
      sending={sending}
      error={error}
      canSend={canSend}
      onSend={send}
      onTextChanged={(change) => setDraft(change.text)}
    />
  );
}

export function CommentComposerSurface(props: {
  readonly placeholder: string;
  readonly bottomInset?: number | undefined;
  readonly input: Ref<TextInputRef>;
  readonly draft: string;
  readonly sending: boolean;
  readonly error: string | null;
  readonly canSend: boolean;
  readonly onSend: () => void;
  readonly onTextChanged: TextInputProps["onTextChanged"];
  readonly onBeforeTextChange?: TextInputProps["onBeforeTextChange"];
  readonly audienceMenu?: ReactNode;
}) {
  const theme = useTheme();
  const sides = useSafeArea("bottom", "left", "right");
  const stacked = props.audienceMenu != null;
  const sendButton = (
    <Pressable
      onPress={props.onSend}
      layout={{
        width: SEND_SIZE,
        height: SEND_SIZE,
        justifyContent: "center",
        alignItems: "center",
      }}
      style={{
        background: props.canSend ? theme.primary : theme.groupedCard,
        cornerRadius: SEND_SIZE / 2,
      }}
    >
      <Icon
        name={props.sending ? "ellipsis" : "arrow.up"}
        size={17}
        color={props.canSend ? theme.primaryForeground : theme.tertiary}
      />
    </Pressable>
  );
  return (
    <View
      layout={{
        position: "absolute",
        left: sides.left + 12,
        right: sides.right + 12,
        bottom: (props.bottomInset ?? sides.bottom) + 8,
        gap: 6,
      }}
    >
      {props.error === null ? null : (
        <Text
          fontSize={13}
          color={theme.danger}
          numberOfLines={0}
          layout={{ paddingLeft: 16, paddingRight: 16 }}
        >
          {props.error}
        </Text>
      )}
      <LiquidGlassView
        style={{
          cornerRadius: COMPOSER_MIN_HEIGHT / 2,
          ...(Platform.OS === "android"
            ? {
                background: theme.composerSurface,
                borderWidth: 1,
                borderColor: theme.composerBorder,
              }
            : {}),
        }}
        layout={{
          flexDirection: stacked ? "column" : "row",
          alignItems: stacked ? "stretch" : "flex-end",
          minHeight: COMPOSER_MIN_HEIGHT,
          paddingLeft: 14,
          paddingRight: 6,
          paddingTop: 6,
          paddingBottom: 6,
          gap: 8,
        }}
      >
        <TextInput
          ref={props.input}
          multiline
          defaultValue={props.draft}
          placeholder={props.placeholder}
          onTextChanged={props.onTextChanged}
          onBeforeTextChange={props.onBeforeTextChange}
          layout={{
            ...(stacked ? {} : { flex: 1 }),
            height: undefined,
            minHeight: stacked ? 56 : SEND_SIZE,
            maxHeight: 140,
            paddingTop: 10,
            paddingBottom: 9,
          }}
        />
        {stacked ? (
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            {props.audienceMenu}
            {sendButton}
          </View>
        ) : (
          sendButton
        )}
      </LiquidGlassView>
    </View>
  );
}
