import type { ScopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import type { MatrixEnvironment } from "@t3tools/client-runtime/environment-matrix";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { useDelayedStatus } from "../../lib/useDelayedStatus";
import { type AppSymbolName, SymbolView } from "./AppSymbol";
import { AppActivityIndicator } from "./AppActivityIndicator";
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
  /**
   * `state` already has the new value. The row keeps its look, ignores taps, and swaps its icon for
   * a spinner when this takes long.
   */
  readonly saving: boolean;
  readonly onChange: (on: boolean) => void;
}) {
  const gt = useGT();
  const { label, state, saving } = props;
  const { details } = state;
  const description = state.note ?? props.description;
  const slow = useDelayedStatus(label, saving ? true : null, 500) !== null;
  return (
    <ListRowLayout
      {...(slow && props.icon !== undefined
        ? { leading: <AppActivityIndicator colorClassName="accent-icon-muted" /> }
        : { icon: props.icon })}
      label={label}
      description={description}
      oneLine={state.note === null || !state.sharedName}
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
          <View pointerEvents={saving ? "none" : "auto"}>
            <ThemedSwitch
              accessibilityLabel={label}
              accessibilityHint={description}
              disabled={state.disabled}
              style={{ alignSelf: "center" }}
              value={state.value}
              onValueChange={(on) => {
                if (!saving) props.onChange(on);
              }}
            />
          </View>
        </View>
      }
    />
  );
}
