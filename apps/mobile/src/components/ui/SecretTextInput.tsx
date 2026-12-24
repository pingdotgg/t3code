import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useState } from "react";
import { View, type ViewProps } from "react-native";

import { cn } from "../../lib/cn";
import { AppTextInput, PLAIN_INPUT_CLASS_NAME, PLAIN_INPUT_LINE_STYLE } from "./AppText";
import { SecretRevealButton } from "./SecretRevealButton";
import type { SecretTextInputProps } from "./SecretTextInput.types";

function resolvePastedLineBreakTrim() {
  try {
    const module = requireOptionalNativeModule<{
      readonly ViewPrototypes?: { readonly T3NativeControls_PastedLineBreakTrim?: unknown };
    }>("T3NativeControls");
    if (!module?.ViewPrototypes?.T3NativeControls_PastedLineBreakTrim) return null;
    return requireNativeView<ViewProps>("T3NativeControls", "PastedLineBreakTrim");
  } catch {
    return null;
  }
}
// iOS pastes a line break into a one-line field as a space; this drops the ones at a paste's ends.
// A build from before the native view keeps the plain field.
const PastedLineBreakTrim = resolvePastedLineBreakTrim();

/** Masked field for a value that must stay out of password managers and suggestions. */
export function SecretTextInput({
  onMount,
  secret = true,
  plain = false,
  ...props
}: SecretTextInputProps) {
  const [revealed, setRevealed] = useState(false);
  const returnKeyType = props.returnKeyType ?? "done";
  const input = (
    <AppTextInput
      ref={onMount}
      className={cn(plain && PLAIN_INPUT_CLASS_NAME, secret && (plain ? "pr-9" : "pr-12"))}
      style={plain ? PLAIN_INPUT_LINE_STYLE : undefined}
      accessibilityLabel={props.accessibilityLabel}
      placeholder={props.placeholder}
      value={props.saving && secret ? "" : props.value}
      onChangeText={props.onChangeText}
      editable={props.editable}
      secureTextEntry={secret && !revealed}
      autoCorrect={false}
      autoCapitalize="none"
      autoComplete="off"
      textContentType="none"
      importantForAutofill="no"
      spellCheck={false}
      returnKeyType={returnKeyType}
      submitBehavior={returnKeyType === "next" ? "submit" : "blurAndSubmit"}
      onSubmitEditing={(event) => props.onSubmitEditing(event.nativeEvent.text)}
    />
  );
  return (
    <View className={cn("justify-center", plain && "flex-1")}>
      {PastedLineBreakTrim ? <PastedLineBreakTrim>{input}</PastedLineBreakTrim> : input}
      {secret ? (
        <View className={cn("absolute", plain ? "-right-2.5" : "right-1.5")}>
          <SecretRevealButton revealed={revealed} onPress={() => setRevealed(!revealed)} />
        </View>
      ) : null}
    </View>
  );
}
