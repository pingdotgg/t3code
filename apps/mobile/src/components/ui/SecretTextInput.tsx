import { useState } from "react";
import { View } from "react-native";

import { AppTextInput } from "./AppText";
import { hasNativeSecretPasteButton, SecretPasteButton } from "./SecretPasteButton";
import { SecretRevealButton } from "./SecretRevealButton";
import type { SecretTextInputProps } from "./SecretTextInput.types";

/** Masked field for a value that must stay out of password managers and suggestions. */
export function SecretTextInput({ onMount, secret = true, ...props }: SecretTextInputProps) {
  const [revealed, setRevealed] = useState(false);
  const returnKeyType = props.returnKeyType ?? "done";
  const showPaste = hasNativeSecretPasteButton && props.editable && props.value.length === 0;
  const trailingPadding = showPaste && secret ? "pr-24" : showPaste || secret ? "pr-12" : undefined;
  return (
    <View className="justify-center">
      <AppTextInput
        ref={onMount}
        className={trailingPadding}
        accessibilityLabel={props.accessibilityLabel}
        placeholder={props.placeholder}
        value={props.value}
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
      {showPaste || secret ? (
        <View className="absolute right-1.5 flex-row items-center gap-1">
          {showPaste ? (
            <SecretPasteButton enabled={props.editable} onPaste={props.onChangeText} />
          ) : null}
          {secret ? (
            <SecretRevealButton revealed={revealed} onPress={() => setRevealed(!revealed)} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
