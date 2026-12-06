import { useState, type RefObject } from "react";
import { Pressable, TextInput, type TextInputInstance, View } from "react-native";

import { cn } from "../../lib/cn";
import { SymbolView } from "./AppSymbol";
import { useAndroidControlSizing } from "./useAndroidControlSizing";

export interface SearchFieldProps {
  readonly autoFocus?: boolean;
  readonly inputRef: RefObject<TextInputInstance | null>;
  readonly accessibilityLabel: string;
  readonly clearAccessibilityLabel: string;
  readonly placeholder: string;
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly onFocus?: () => void;
  readonly onBlur?: () => void;
  readonly onSubmit?: () => void;
  readonly onClear?: () => void;
  readonly containerClassName?: string;
}

export function SearchField({
  inputRef,
  autoFocus = true,
  accessibilityLabel,
  clearAccessibilityLabel,
  placeholder,
  value,
  onChangeText,
  onFocus,
  onBlur,
  onSubmit,
  onClear,
  containerClassName,
}: SearchFieldProps) {
  const { scale, mediumIconSize } = useAndroidControlSizing();
  // The owner's query can reach this field several commits after a keystroke. Show the native
  // text locally and skip `value`s this field sent itself, so a late one cannot rewrite the field.
  const [field, setField] = useState({ text: value, value, sent: [] as string[] });
  if (field.value !== value) {
    const echo = field.sent.indexOf(value);
    setField(
      echo === -1
        ? { text: value, value, sent: [] }
        : { text: field.text, value, sent: field.sent.slice(echo + 1) },
    );
  }
  const changeText = (text: string) => {
    setField((current) => ({ ...current, text, sent: [...current.sent, text] }));
    onChangeText(text);
  };
  return (
    <View
      className={cn(
        "min-w-0 flex-1 flex-row items-center rounded-full border border-input-border bg-input",
        containerClassName,
      )}
      style={{
        minHeight: Math.max(48, 42 * scale),
        gap: 7 * scale,
        paddingHorizontal: 10.5 * scale,
      }}
    >
      <SymbolView
        name="magnifyingglass"
        size={mediumIconSize}
        tintColorClassName="accent-foreground-muted"
      />
      <TextInput
        ref={inputRef}
        accessibilityLabel={accessibilityLabel}
        autoFocus={autoFocus}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        placeholder={placeholder}
        placeholderTextColorClassName="accent-placeholder"
        selectionColorClassName="accent-focus/32"
        cursorColorClassName="accent-focus"
        selectionHandleColorClassName="accent-focus"
        className="min-w-0 flex-1 font-sans text-base text-foreground"
        style={{ minHeight: Math.max(48, 42 * scale), paddingVertical: 7 * scale }}
        value={field.text}
        onChangeText={changeText}
        onFocus={onFocus}
        onBlur={onBlur}
        onSubmitEditing={onSubmit}
      />
      {field.text.length > 0 ? (
        <Pressable
          accessibilityLabel={clearAccessibilityLabel}
          accessibilityRole="button"
          hitSlop={10}
          onPress={() => {
            onClear?.();
            changeText("");
            inputRef.current?.focus();
          }}
        >
          <SymbolView
            name="xmark.circle.fill"
            size={mediumIconSize}
            tintColorClassName="accent-foreground-muted"
          />
        </Pressable>
      ) : null}
    </View>
  );
}
