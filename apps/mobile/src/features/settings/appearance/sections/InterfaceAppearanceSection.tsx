import { useAtomValue } from "@effect/atom-react";
import {
  MAX_APPEARANCE_CONTRAST,
  MIN_APPEARANCE_CONTRAST,
  type EffortDisplay,
} from "@t3tools/contracts/settings";
import Constants from "expo-constants";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";

import { Menu } from "../../../../components/ui/Menu";
import { SliderRow } from "../../../../components/ui/SliderRow";
import { resolveMobileStageLabel } from "../../../../lib/mobileBranding";
import { THEME_CONTRAST_STEP } from "../../../../lib/mobileTheme";
import {
  effortDisplayAtom,
  persistComposerContextAtom,
  saveMobilePreferences,
  stageBadgeEnabledAtom,
} from "../../../../state/preferences";
import { useAtomCommand } from "../../../../state/use-atom-command";
import { SettingsRow } from "../../components/SettingsRow";
import { SettingsSection } from "../../components/SettingsSection";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";

const EFFORT_DISPLAY_LABELS: Record<EffortDisplay, string | Msg> = {
  label: msg({ context: "show effort as a word" })`Word`,
  bars: msg({ context: "show effort as bars" })`Bars`,
};
const EFFORT_DISPLAYS = ["label", "bars"] as const;

export function InterfaceAppearanceSection() {
  const gt = useGT();
  const m = useMessages();
  const { isReady, contrast, setContrast } = useAppearancePreferences();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const effortDisplay = useAtomValue(effortDisplayAtom);
  const persistComposerContext = useAtomValue(persistComposerContextAtom);
  const stageBadgeEnabled = useAtomValue(stageBadgeEnabledAtom);
  const stageLabel = resolveMobileStageLabel(Constants.expoConfig?.extra?.appVariant);
  return (
    <SettingsSection
      title={gt`Interface`}
      footer={gt`Branch controls stay above the message box after a thread starts.`}
    >
      <SliderRow
        disabled={!isReady}
        icon="sun.max"
        label={gt`Contrast`}
        min={MIN_APPEARANCE_CONTRAST}
        max={MAX_APPEARANCE_CONTRAST}
        step={THEME_CONTRAST_STEP}
        value={contrast}
        valueLabel={`${contrast}%`}
        onChange={setContrast}
      />
      <Menu
        title={gt`Effort display`}
        actions={EFFORT_DISPLAYS.map((id) => ({
          id,
          title: m(EFFORT_DISPLAY_LABELS[id]),
          state: id === effortDisplay ? ("on" as const) : ("off" as const),
        }))}
        onPressAction={({ nativeEvent }) => {
          const next = EFFORT_DISPLAYS.find((id) => id === nativeEvent.event);
          if (next) void savePreferences({ effortDisplay: next });
        }}
      >
        <SettingsRow
          disabled={!isReady}
          icon="chart.bar.xaxis"
          label={gt`Effort display`}
          valuePosition="trailing"
          value={m(EFFORT_DISPLAY_LABELS[effortDisplay])}
        />
      </Menu>
      <SettingsSwitchRow
        disabled={!isReady}
        icon="arrow.triangle.branch"
        label={gt`Keep branch controls`}
        value={persistComposerContext}
        onValueChange={(value) => void savePreferences({ persistComposerContext: value })}
      />
      {stageLabel === null ? null : (
        <SettingsSwitchRow
          disabled={!isReady}
          icon="tag"
          label={gt`Version pill`}
          value={stageBadgeEnabled}
          onValueChange={(value) => void savePreferences({ stageBadgeEnabled: value })}
        />
      )}
    </SettingsSection>
  );
}
