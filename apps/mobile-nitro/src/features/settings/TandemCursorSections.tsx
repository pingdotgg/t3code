import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  TANDEM_CURSOR_PRESETS,
  TANDEM_CURSOR_STYLES,
  type TandemCursorStyle,
} from "@t3tools/contracts/desktopControl";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  tandemCursorColorLabel,
  tandemCursorStyleLabel,
} from "@t3tools/client-runtime/contract-labels";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ChoiceRow } from "./controls.tsx";

const DESCRIPTIONS = {
  named: msg("An arrow with a small Tandem tag. The default."),
  orb: msg("A small glass marble."),
  reticle: msg("A see-through ring."),
  hybrid: msg("An orb that clears into a ring over what it clicks."),
} as const satisfies Record<TandemCursorStyle, unknown>;

/** One machine's Tandem cursor: style, then color. A custom color is chosen on web or desktop. */
export function TandemCursorSections(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: EnvironmentServerConfig;
  readonly onUpdate: (environmentId: EnvironmentId, patch: ServerSettingsPatch) => void;
}) {
  const { environmentId, label, config, onUpdate } = props;
  const m = useMessages();
  const theme = useTheme();
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = config.managedPolicy;
  const styleLocked = !writable || isManagedSettingPath(policy, "tandemCursorStyle");
  const colorLocked = !writable || isManagedSettingPath(policy, "tandemCursorColor");
  const style = config.settings.tandemCursorStyle;
  const color = config.settings.tandemCursorColor.toLowerCase();
  const custom = !TANDEM_CURSOR_PRESETS.some((preset) => preset.hex === color);
  const swatch = (hex: string, name: string, selected: boolean) => (
    <Pressable
      key={hex}
      onPress={() => {
        if (!colorLocked && !selected) onUpdate(environmentId, { tandemCursorColor: hex });
      }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 14,
          minHeight: 48,
          paddingLeft: 18,
          paddingRight: 18,
        }}
      >
        <View layout={{ width: 22, height: 22 }} style={{ background: hex, cornerRadius: 11 }} />
        <View layout={{ flex: 1 }}>
          <Text fontSize={17} color={colorLocked ? theme.tertiary : theme.foreground}>
            {name}
          </Text>
        </View>
        {selected ? <Icon name="checkmark" size={17} color={theme.primaryText} /> : null}
      </View>
    </Pressable>
  );
  return (
    <>
      <GroupedSection
        key="style"
        title={m(msg`Tandem cursor on ${{ machine: label }}`)}
        footer={m(
          msg(
            "How the agent's cursor looks while it uses this Mac. The named pointer carries a small Tandem tag, so you can always tell it from your own.",
          ),
        )}
      >
        {TANDEM_CURSOR_STYLES.map((option) => (
          <ChoiceRow
            key={option}
            title={tandemCursorStyleLabel(option, m)}
            description={m(DESCRIPTIONS[option])}
            selected={style === option}
            disabled={styleLocked}
            onPress={() => onUpdate(environmentId, { tandemCursorStyle: option })}
          />
        ))}
      </GroupedSection>
      <GroupedSection
        key="color"
        title={m(msg`Tandem cursor color on ${{ machine: label }}`)}
        footer={m(
          msg(
            "Every shade of the cursor, its glow and its click ripple comes from this color. Pick a custom color in Settings on web or desktop.",
          ),
        )}
      >
        {TANDEM_CURSOR_PRESETS.map((preset) =>
          swatch(preset.hex, tandemCursorColorLabel(preset.name, m), preset.hex === color),
        )}
        {custom ? swatch(color, m(msg`Custom (${{ hex: color }})`), true) : null}
      </GroupedSection>
    </>
  );
}
