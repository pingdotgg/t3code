import { msg } from "gt-i18n";
import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { LiquidGlassView } from "nitro-ui-glass";
import { Text, TextInput, type TextInputRef, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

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
            style={{
              background: color ? colorWithAlpha(color, 0x24 / 255) : theme.groupedCard,
              cornerRadius: 10,
            }}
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
  /** The caller's saved text, which `onDraftChange` keeps up to date. */
  readonly savedDraft?: string;
  /** Why the caller could not read or save it. */
  readonly draftError?: string | null;
  readonly onDraftChange?: (text: string) => void;
  /** The saved text is being sent, also by a composer that has closed since. */
  readonly posting?: boolean;
  readonly onSend: (body: string) => Promise<string | null>;
}) {
  const theme = useTheme();
  const m = useMessages();
  const sides = useSafeArea("left", "right");
  const bottomInset = useBottomInset();
  const input = useRef<TextInputRef>(null);
  const [draft, setDraft] = useState(props.savedDraft ?? "");
  const draftRef = useRef(draft);
  // `setText` waits for a composing word to end; the input then reports its old text once more.
  const replacing = useRef(false);
  const [sendStarted, setSending] = useState(false);
  // A second tap can arrive before the first one's render.
  const sendRunning = useRef(false);
  const sending = sendStarted || props.posting === true;
  const [sendError, setError] = useState<string | null>(null);
  const error = sendError ?? props.draftError ?? null;
  const canSend = draft.trim() !== "" && !sending;

  const replaceText = (text: string) => {
    draftRef.current = text;
    setDraft(text);
    replacing.current = input.current?.markedTextRange !== undefined;
    input.current?.setText(text);
    if (replacing.current) input.current?.blur();
  };

  const showSavedDraft = useEffectEvent((text: string) => {
    if (text !== draftRef.current) replaceText(text);
  });

  // The native input owns its text, so a draft the caller loads or clears is pushed in.
  useLayoutEffect(() => {
    if (props.savedDraft !== undefined) showSavedDraft(props.savedDraft);
  }, [props.savedDraft]);

  const send = () => {
    if (!canSend || sendRunning.current) return;
    const body = draft;
    sendRunning.current = true;
    setSending(true);
    setError(null);
    void props.onSend(body).then((failure) => {
      sendRunning.current = false;
      setSending(false);
      if (failure !== null) {
        setError(failure);
        return;
      }
      // Already empty when the caller cleared its saved draft first.
      if (draftRef.current !== body && draftRef.current !== "") return;
      replaceText("");
      input.current?.blur();
    });
  };

  return (
    <View
      layout={{
        position: "absolute",
        left: sides.left + 12,
        right: sides.right + 12,
        bottom: (props.bottomInset ?? bottomInset) + 8,
        gap: 6,
      }}
    >
      {error === null ? null : (
        <Text
          fontSize={13}
          color={theme.danger}
          numberOfLines={0}
          layout={{ paddingLeft: 16, paddingRight: 16 }}
        >
          {error}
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
          flexDirection: "row",
          alignItems: "flex-end",
          minHeight: COMPOSER_MIN_HEIGHT,
          paddingLeft: 14,
          paddingRight: 6,
          paddingTop: 6,
          paddingBottom: 6,
          gap: 8,
        }}
      >
        <TextInput
          ref={input}
          multiline
          defaultValue={draft}
          placeholder={props.placeholder}
          onTextChanged={(change) => {
            if (replacing.current) {
              replacing.current = change.markedTextRange !== undefined;
              return;
            }
            draftRef.current = change.text;
            setDraft(change.text);
            props.onDraftChange?.(change.text);
          }}
          layout={{
            flex: 1,
            height: undefined,
            minHeight: SEND_SIZE,
            maxHeight: 140,
            paddingTop: 10,
            paddingBottom: 9,
          }}
        />
        <Pressable
          onPress={send}
          accessibilityTitle={m(msg("Post comment"))}
          layout={{
            width: SEND_SIZE,
            height: SEND_SIZE,
            justifyContent: "center",
            alignItems: "center",
          }}
          style={{
            background: canSend ? theme.primary : theme.groupedCard,
            cornerRadius: SEND_SIZE / 2,
          }}
        >
          <Icon
            name={sending ? "ellipsis" : "arrow.up"}
            size={17}
            color={canSend ? theme.primaryForeground : theme.tertiary}
          />
        </Pressable>
      </LiquidGlassView>
    </View>
  );
}
