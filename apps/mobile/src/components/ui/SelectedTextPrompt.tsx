import { useState, type ReactNode } from "react";
import { KeyboardAvoidingView, Modal, Pressable, TextInput, View } from "react-native";

import { AppText as Text } from "./AppText";
import { useControlTheme } from "./useControlTheme";

// Alert.prompt cannot preselect its text, so a request that needs it renders this instead.
export function SelectedTextPrompt(props: {
  readonly title: string;
  readonly icon?: ReactNode;
  readonly summary?: string;
  readonly message?: string;
  readonly initialValue: string;
  readonly placeholder: string;
  readonly cancelText: string;
  readonly confirmText: string;
  readonly onCancel: () => void;
  readonly onConfirm: (value: string) => void;
}) {
  const { colors } = useControlTheme();
  const [value, setValue] = useState(props.initialValue);
  // selectTextOnFocus is ignored when the field autofocuses, so the whole name is selected until the user edits.
  const [selection, setSelection] = useState<{ start: number; end: number } | undefined>({
    start: 0,
    end: props.initialValue.length,
  });
  return (
    <Modal transparent animationType="fade" onRequestClose={props.onCancel}>
      <KeyboardAvoidingView behavior="padding" className="flex-1">
        <View className="flex-1 items-center justify-center bg-black/50 px-8">
          <View className="w-full max-w-[340px] gap-3 rounded-3xl border border-border bg-sheet-solid p-5">
            <Text className="text-center text-base font-t3-bold text-foreground">
              {props.title}
            </Text>
            {props.summary || props.icon ? (
              <View className="flex-row flex-wrap items-center justify-center gap-x-1.5 gap-y-1">
                {props.icon}
                <Text className="shrink text-center text-sm text-foreground-muted">
                  {props.summary ?? props.message}
                </Text>
              </View>
            ) : null}
            <TextInput
              autoFocus
              value={value}
              selection={selection}
              onSelectionChange={(event) => {
                const { start, end } = event.nativeEvent.selection;
                if (start !== 0 || end !== props.initialValue.length) setSelection(undefined);
              }}
              onChangeText={(next) => {
                setSelection(undefined);
                setValue(next);
              }}
              placeholder={props.placeholder}
              placeholderTextColor={colors["--color-foreground-muted"]}
              returnKeyType="done"
              onSubmitEditing={() => props.onConfirm(value)}
              className="min-h-[44px] rounded-full bg-secondary px-4 text-center text-base text-foreground"
            />
            <View className="flex-row gap-3">
              <Pressable
                accessibilityRole="button"
                onPress={props.onCancel}
                className="min-h-[44px] flex-1 items-center justify-center rounded-full bg-secondary active:bg-subtle"
              >
                <Text className="text-base font-t3-medium text-foreground">{props.cancelText}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => props.onConfirm(value)}
                className="min-h-[44px] flex-1 items-center justify-center rounded-full bg-secondary active:bg-subtle"
              >
                <Text className="text-base font-t3-bold text-foreground">{props.confirmText}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
