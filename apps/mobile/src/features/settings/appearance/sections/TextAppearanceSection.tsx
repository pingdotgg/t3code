import { useGT } from "gt-react-native";

import {
  BASE_FONT_SIZE_STEP,
  MAX_BASE_FONT_SIZE,
  MIN_BASE_FONT_SIZE,
} from "../../../../lib/appearancePreferences";
import { SettingsSection } from "../../components/SettingsSection";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";
import {
  AppearancePreviewSeparator,
  TextAppearancePreview,
} from "../components/AppearancePreviews";
import {
  FONT_CHOICES,
  FontMenuRow,
  MONO_FONT_CHOICES,
  PROMPT_FONT_CHOICES,
} from "../components/FontMenuRow";
import { FontSizeSliderRow } from "../components/FontSizeSliderRow";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";

export function TextAppearanceSection() {
  const gt = useGT();
  const {
    isReady,
    appearance,
    setBaseFontSize,
    fontId,
    setFontId,
    monoFontId,
    setMonoFontId,
    promptFontId,
    setPromptFontId,
    mathRenderingEnabled,
    setMathRenderingEnabled,
  } = useAppearancePreferences();

  return (
    <SettingsSection title={gt({ context: "settings section for text size" })`Text`}>
      <TextAppearancePreview fontSize={appearance.baseFontSize} />
      <AppearancePreviewSeparator />
      <FontSizeSliderRow
        disabled={!isReady}
        icon="textformat.size"
        label={gt`Text size`}
        max={MAX_BASE_FONT_SIZE}
        min={MIN_BASE_FONT_SIZE}
        onChange={setBaseFontSize}
        step={BASE_FONT_SIZE_STEP}
        value={appearance.baseFontSize}
        valueLabel={gt`${{ size: appearance.baseFontSize }} pt`}
      />
      <FontMenuRow
        disabled={!isReady}
        icon="textformat"
        label={gt({ context: "settings row for the app typeface" })`Font`}
        choices={FONT_CHOICES}
        selected={fontId}
        onSelect={setFontId}
      />
      <FontMenuRow
        disabled={!isReady}
        icon="pencil"
        label={gt({ context: "settings row for the typeface of the message box" })`Prompt font`}
        choices={PROMPT_FONT_CHOICES}
        selected={promptFontId ?? "app"}
        onSelect={(id) => setPromptFontId(id === "app" ? null : id)}
      />
      <FontMenuRow
        disabled={!isReady}
        icon="chevron.left.forwardslash.chevron.right"
        label={gt({
          context: "settings row for the typeface of code, diffs, and the terminal",
        })`Monospace font`}
        choices={MONO_FONT_CHOICES}
        selected={monoFontId}
        onSelect={setMonoFontId}
      />
      <SettingsSwitchRow
        disabled={!isReady}
        icon="plusminus"
        label={gt`Render math`}
        value={mathRenderingEnabled}
        onValueChange={setMathRenderingEnabled}
      />
    </SettingsSection>
  );
}
