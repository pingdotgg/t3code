import { requireNativeView } from "expo";
import { useState } from "react";
import { View, type ViewProps } from "react-native";

import { cn } from "../../lib/cn";
import { AppTextInput, PLAIN_INPUT_CLASS_NAME, PLAIN_INPUT_LINE_STYLE } from "./AppText";
import { SecretRevealButton } from "./SecretRevealButton";
import type { SecretTextInputProps } from "./SecretTextInput.types";

/** Drops the line breaks at the ends of a paste, which iOS would turn into spaces. */
const TrimmedPaste = requireNativeView<ViewProps>("T3NativeControls", "TrimmedPaste");

/** Masked field for a value that must stay out of password managers and suggestions. */
export function SecretTextInput({
  onMount,
  secret = true,
  plain = false,
  ...props
}: SecretTextInputProps) {
  const [revealed, setRevealed] = useState(false);
  const returnKeyType = props.returnKeyType ?? "done";
  return (
    <View className={cn("justify-center", plain && "flex-1")}>
      <TrimmedPaste>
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
      </TrimmedPaste>
      {secret ? (
        <View className={cn("absolute", plain ? "-right-2.5" : "right-1.5")}>
          <SecretRevealButton revealed={revealed} onPress={() => setRevealed(!revealed)} />
        </View>
      ) : null}
    </View>
  );
}
