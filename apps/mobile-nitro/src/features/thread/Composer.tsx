import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { useRef, useState } from "react";
import { LiquidGlassView } from "react-nitro-glass";
import { Text, TextInput, type TextInputRef, View } from "react-nitro-renderer";

import { openModelPicker, useModelSummary } from "../modelPicker/ModelPicker.tsx";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { sendMessage } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useDictation } from "./dictation.ts";

const MIN_HEIGHT = 52;
const BUTTON = 40;
// About six lines before the draft scrolls inside the composer.
const MAX_INPUT_HEIGHT = 140;

function formatElapsed(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function RoundButton(props: {
  readonly icon: string;
  readonly onPress: () => void;
  readonly filled: boolean;
  readonly enabled?: boolean;
}) {
  const theme = useTheme();
  const enabled = props.enabled ?? true;
  return (
    <Pressable
      onPress={() => {
        if (enabled) props.onPress();
      }}
      layout={{ width: BUTTON, height: BUTTON, justifyContent: "center", alignItems: "center" }}
      style={{
        background: props.filled && enabled ? theme.primary : theme.groupedCard,
        cornerRadius: BUTTON / 2,
      }}
    >
      <Icon
        name={props.icon}
        size={17}
        color={
          !enabled ? theme.tertiary : props.filled ? theme.primaryForeground : theme.foreground
        }
      />
    </Pressable>
  );
}

function Waveform(props: { readonly levels: ReadonlyArray<number> }) {
  const theme = useTheme();
  return (
    <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 2, height: 24 }}>
      {props.levels.map((value, index) => (
        <View
          // Bars are positional: index is the slot, its height the level shifting through it.
          // oxlint-disable-next-line react/no-array-index-key
          key={index}
          layout={{ width: 3, height: 3 + value * 21 }}
          style={{ background: theme.secondary, cornerRadius: 1.5 }}
        />
      ))}
    </View>
  );
}

/** The model the next message runs on; opens the picker. Collapses to its icon while typing. */
function ModelChip(props: { readonly threadRef: ScopedThreadRef; readonly compact: boolean }) {
  const theme = useTheme();
  const summary = useModelSummary(props.threadRef);
  return (
    <Pressable
      onPress={() => openModelPicker(props.threadRef)}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        height: BUTTON,
        paddingLeft: 10,
        paddingRight: 10,
        maxWidth: props.compact ? undefined : 150,
      }}
      style={{ background: theme.groupedCard, cornerRadius: BUTTON / 2 }}
    >
      {summary.driver === null ? null : <ProviderIcon driver={summary.driver} size={15} />}
      {props.compact ? null : (
        <Text
          fontSize={13}
          color={theme.foreground}
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={{ flexShrink: 1 }}
        >
          {summary.effortLabel ? `${summary.label} · ${summary.effortLabel}` : summary.label}
        </Text>
      )}
      <Icon name="chevron.up.chevron.down" size={10} color={theme.secondary} />
    </Pressable>
  );
}

/** The thread's glass composer: a growing multi-line draft, dictation and send. */
export function Composer(props: {
  readonly threadRef: ScopedThreadRef;
  readonly bottomInset: number;
  /** Sends somewhere other than the thread (a new-thread draft); resolves an error or null. */
  readonly onSend?: (text: string) => Promise<string | null>;
  readonly placeholder?: string;
  /** Shown above the draft, like apps/mobile's new-task context controls. */
  readonly accessory?: React.ReactNode;
}) {
  const theme = useTheme();
  const input = useRef<TextInputRef>(null);
  const [draft, setDraft] = useState("");
  const draftRef = useRef("");
  const selection = useRef<{ start: number; end: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const replaceDraft = (text: string) => {
    draftRef.current = text;
    selection.current = { start: text.length, end: text.length };
    setDraft(text);
    input.current?.setText(text);
  };

  const dictation = useDictation({
    read: () => {
      const text = draftRef.current;
      return {
        ownerKey: `${props.threadRef.environmentId}:${props.threadRef.threadId}`,
        text,
        selection: selection.current ?? { start: text.length, end: text.length },
      };
    },
    commit: replaceDraft,
  });
  const phase = dictation.state.phase;
  const capturing = phase === "preparing" || phase === "recording";
  const transcribing = phase === "transcribing" || phase === "post-processing";
  const canSend = draft.trim() !== "" && !capturing && !transcribing;

  const send = () => {
    const text = draft.trim();
    if (!canSend) return;
    replaceDraft("");
    setError(null);
    input.current?.blur();
    if (props.onSend) {
      void props.onSend(text).then((failure) => {
        if (failure === null) return;
        setError(failure);
        replaceDraft(text);
      });
      return;
    }
    void sendMessage({ ...props.threadRef, text }).then((result) => {
      if (result === null) setError("This thread is still loading.");
      else if (result._tag === "Failure")
        setError(Cause.pretty(result.cause).split("\n")[0] ?? null);
    });
  };

  const message = dictation.state.error ?? error;
  return (
    <View
      layout={{ position: "absolute", left: 12, right: 12, bottom: props.bottomInset + 8, gap: 6 }}
    >
      {props.accessory}
      {message === null ? null : (
        <Text fontSize={13} color={theme.danger} layout={{ paddingLeft: 16, paddingRight: 16 }}>
          {message}
        </Text>
      )}
      <LiquidGlassView
        style={{ cornerRadius: MIN_HEIGHT / 2 }}
        layout={{
          flexDirection: "row",
          alignItems: "flex-end",
          minHeight: MIN_HEIGHT,
          paddingLeft: 14,
          paddingRight: 6,
          paddingTop: 6,
          paddingBottom: 6,
          gap: 8,
        }}
      >
        {capturing ? (
          <View
            layout={{
              flex: 1,
              height: BUTTON,
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
            }}
          >
            <View
              layout={{ width: 8, height: 8 }}
              style={{ background: theme.danger, cornerRadius: 4 }}
            />
            <Text fontSize={15} color={theme.foreground} layout={{ minWidth: 34 }}>
              {formatElapsed(dictation.elapsedSeconds)}
            </Text>
            <Waveform levels={dictation.levels} />
          </View>
        ) : (
          <TextInput
            ref={input}
            multiline
            defaultValue={draft}
            placeholder={transcribing ? "Transcribing…" : (props.placeholder ?? "Ask anything")}
            onTextChanged={(change) => {
              draftRef.current = change.text;
              setDraft(change.text);
            }}
            onSelectionChanged={(change) => {
              selection.current = change.selectedTextRange ?? null;
            }}
            // Unset height sizes the input to its text; the cap scrolls longer drafts.
            // Padding is the text inset: it centres one line on the 40 pt buttons.
            layout={{
              flex: 1,
              height: undefined,
              minHeight: BUTTON,
              maxHeight: MAX_INPUT_HEIGHT,
              paddingTop: 10,
              paddingBottom: 9,
            }}
          />
        )}
        {capturing || transcribing ? (
          <>
            <RoundButton icon="xmark" onPress={dictation.cancel} filled={false} />
            <RoundButton
              icon="checkmark"
              onPress={dictation.stop}
              filled
              enabled={phase === "recording"}
            />
          </>
        ) : (
          <>
            <ModelChip threadRef={props.threadRef} compact />
            <RoundButton icon="mic" onPress={dictation.start} filled={false} />
            <RoundButton icon="arrow.up" onPress={send} filled enabled={canSend} />
          </>
        )}
      </LiquidGlassView>
    </View>
  );
}
