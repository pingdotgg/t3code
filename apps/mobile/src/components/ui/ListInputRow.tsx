import { plainTypedText } from "@t3tools/client-runtime/typed-text";
import { useGT } from "gt-react-native";
import { useRef } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";

import { cn } from "../../lib/cn";
import { SymbolView } from "./AppSymbol";
import { AppText, AppTextInput, PLAIN_INPUT_CLASS_NAME, PLAIN_INPUT_LINE_STYLE } from "./AppText";
import { SecretTextInput } from "./SecretTextInput";

type ListInputRowProps = {
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly placeholder?: string;
  /** One line under the row, such as which environment can't change. */
  readonly description?: string | undefined;
  readonly disabled?: boolean;
  /**
   * For names, paths and addresses: the keyboard doesn't capitalize, correct or restyle what is
   * typed. "url" also brings up the URL keyboard.
   */
  readonly keyboard?: "verbatim" | "url";
  /** For a value that can be secret: true masks it, with an eye to show it; false shows it. */
  readonly secret?: boolean;
  /** The environment holds a value it doesn't send; typing replaces it. */
  readonly stored?: boolean;
  /** The form is saving, after which a value that can be secret leaves the screen. */
  readonly saving?: boolean;
  readonly multiline?: boolean;
  /** Puts the cursor here as the row appears. Not for a value that can be secret. */
  readonly autoFocus?: boolean;
  /** Adds a remove button at the end of the row, for one of a list of values. */
  readonly remove?: { readonly label: string; readonly onPress: () => void };
  readonly returnKeyType?: "next" | "done";
  readonly onSubmit?: (value: string) => void;
  /** Not called for a value that can be secret: its Android field doesn't report it. */
  readonly onEndEditing?: (value: string) => void;
} & (
  | { readonly label: string; readonly accessibilityLabel?: string }
  | { readonly label?: undefined; readonly accessibilityLabel: string }
);

/** A text field as a row of a ListSection: its label leading, and no box around the input. */
export function ListInputRow(props: ListInputRowProps) {
  const gt = useGT();
  const { fontScale } = useWindowDimensions();
  const input = useRef<{ readonly focus: () => void } | null>(null);
  const { label, disabled = false, multiline = false } = props;
  const accessibilityLabel = props.accessibilityLabel ?? props.label ?? "";
  const placeholder = props.stored ? gt`Saved. Type to replace it.` : (props.placeholder ?? "");
  const verbatim = props.keyboard !== undefined;
  const stacked = fontScale >= 1.5;
  const change = (next: string) => {
    if (disabled) return;
    props.onChangeText(
      verbatim && props.secret !== true ? plainTypedText(props.value, next) : next,
    );
  };
  const row = (
    <Pressable
      // The input is the accessible element; the rest of the row only focuses it.
      accessible={false}
      disabled={disabled}
      onPress={() => input.current?.focus()}
      className={cn(
        "min-h-14 px-4 py-3",
        label !== undefined && !stacked ? "flex-row items-center gap-3" : "justify-center gap-1",
      )}
    >
      {label === undefined ? null : (
        <AppText
          textRole="body"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className={cn("text-foreground", !stacked && "w-28")}
        >
          {label}
        </AppText>
      )}
      <View className={cn("flex-row items-center", !stacked && label !== undefined && "flex-1")}>
        {props.secret === undefined ? (
          <AppTextInput
            ref={(view) => {
              input.current = view;
            }}
            accessibilityLabel={accessibilityLabel}
            accessibilityState={{ disabled }}
            accessibilityHint={props.description}
            value={props.value}
            onChangeText={change}
            placeholder={placeholder}
            autoFocus={props.autoFocus}
            editable={!disabled}
            multiline={multiline}
            // The row grows with its text and the form scrolls.
            scrollEnabled={!multiline}
            returnKeyType={props.returnKeyType}
            onSubmitEditing={(event) => props.onSubmit?.(event.nativeEvent.text)}
            onEndEditing={(event) => props.onEndEditing?.(event.nativeEvent.text)}
            className={cn(
              PLAIN_INPUT_CLASS_NAME,
              "flex-1",
              multiline && "min-h-24",
              disabled && "text-foreground-muted",
            )}
            style={multiline ? undefined : PLAIN_INPUT_LINE_STYLE}
            textAlignVertical={multiline ? "top" : "center"}
            {...(verbatim
              ? {
                  autoCapitalize: "none",
                  autoComplete: "off",
                  autoCorrect: false,
                  importantForAutofill: "no",
                  spellCheck: false,
                  textContentType: "none",
                  keyboardType: props.keyboard === "url" ? "url" : "default",
                }
              : {})}
          />
        ) : (
          <SecretTextInput
            plain
            onMount={(handle) => {
              input.current = handle;
            }}
            accessibilityLabel={accessibilityLabel}
            placeholder={placeholder}
            secret={props.secret}
            saving={props.saving}
            value={props.value}
            onChangeText={change}
            editable={!disabled}
            {...(props.returnKeyType === undefined ? {} : { returnKeyType: props.returnKeyType })}
            onSubmitEditing={(value) => props.onSubmit?.(value)}
          />
        )}
        {props.remove ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.remove.label}
            disabled={disabled}
            hitSlop={12}
            // In a sheet, iOS reports a touch twice, and the row would take the second.
            cancelable={false}
            onPress={props.remove.onPress}
            className="size-6 items-center justify-center active:opacity-70"
          >
            <SymbolView name="xmark" size={15} tintColorClassName="accent-icon-muted" />
          </Pressable>
        ) : null}
      </View>
    </Pressable>
  );
  return props.description === undefined ? (
    row
  ) : (
    <View>
      {row}
      <AppText
        textRole="footnote"
        numberOfLines={1}
        className="-mt-2 px-4 pb-3 text-foreground-muted"
      >
        {props.description}
      </AppText>
    </View>
  );
}
