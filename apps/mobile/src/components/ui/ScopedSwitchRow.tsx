import type { ScopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import type { MatrixEnvironment } from "@t3tools/client-runtime/environment-matrix";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { type AppSymbolName, SymbolView } from "./AppSymbol";
import * as Dialog from "./Dialog";
import { ListRowLayout } from "./ListRowLayout";
import { ThemedSwitch } from "./ThemedSwitch";

/** One switch for every environment in scope. Off while they differ, with a line that says where. */
export function ScopedSwitchRow(props: {
  readonly icon?: AppSymbolName;
  readonly label: string;
  /**
   * What the setting is for, in one line; the state's own note replaces it. Longer text belongs in
   * the section's footer.
   */
  readonly description?: string;
  readonly state: ScopedSwitch<MatrixEnvironment>;
  /** The value being saved, or saved and not reported back yet. */
  readonly pending: { readonly on: boolean; readonly busy: boolean } | null;
  readonly onChange: (on: boolean) => void;
}) {
  const gt = useGT();
  const { label, state, pending } = props;
  const { details } = state;
  const description = pending?.busy
    ? gt`Saving…`
    : ((pending === null ? state.note : null) ?? props.description);
  const disabled = state.disabled || pending?.busy === true;
  return (
    <ListRowLayout
      icon={props.icon}
      label={label}
      description={description}
      oneLine
      accessory={
        <View className="flex-row items-center gap-2">
          {details === null ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Details for ${{ setting: label }}`}
              hitSlop={11}
              onPress={() => Dialog.alert(label, details)}
              className="active:opacity-60"
            >
              <SymbolView
                name="info.circle"
                size={20}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </Pressable>
          )}
          <ThemedSwitch
            accessibilityLabel={label}
            accessibilityHint={description}
            disabled={disabled}
            style={{ alignSelf: "center" }}
            value={pending?.on ?? state.value}
            onValueChange={props.onChange}
          />
        </View>
      }
    />
  );
}
