import type { PluginSettingRow } from "@t3tools/client-runtime/state/pluginSettings";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

/** A field's value as text; a secret shows only whether one is saved. */
export function describePluginSettingValue(
  { field, value, saved, isDefault }: PluginSettingRow,
  resolve: MessageResolver = mSource,
) {
  if (field.type === "secret") return saved ? resolve(msg("Saved")) : resolve(msg("Not set"));
  if (value === undefined) return resolve(msg("Not set"));
  const text =
    field.type === "boolean"
      ? value === true
        ? resolve(msg("On"))
        : resolve(msg("Off"))
      : field.type === "select"
        ? (field.options.find((option) => option.value === value)?.label ?? String(value))
        : String(value);
  // A saved value that no longer fits falls back to the default, and says so.
  return isDefault ? resolve(msg`${{ text }} (default)`) : text;
}
