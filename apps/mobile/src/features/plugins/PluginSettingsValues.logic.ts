import type { PluginSettingRow } from "@t3tools/client-runtime/state/pluginSettings";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";

/** A field's value as text; a secret shows only whether one is saved. */
export function describePluginSettingValue({ field, value, saved, isDefault }: PluginSettingRow) {
  if (field.type === "secret") return saved ? m(msg("Saved")) : m(msg("Not set"));
  if (value === undefined) return m(msg("Not set"));
  const text =
    field.type === "boolean"
      ? value === true
        ? m(msg("On"))
        : m(msg("Off"))
      : field.type === "select"
        ? (field.options.find((option) => option.value === value)?.label ?? String(value))
        : String(value);
  // A saved value that no longer fits falls back to the default, and says so.
  return isDefault ? m(msg`${{ text }} (default)`) : text;
}
