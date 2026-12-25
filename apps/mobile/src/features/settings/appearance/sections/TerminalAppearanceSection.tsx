import { useGT } from "gt-react-native";
import { useFormattingLocale } from "../../../../i18n/formattingLocale";
import {
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  TERMINAL_FONT_SIZE_STEP,
} from "../../../../lib/appearancePreferences";
import { SettingsSection } from "../../components/SettingsSection";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";
import {
  AppearancePreviewSeparator,
  TerminalAppearancePreview,
} from "../components/AppearancePreviews";
import { FontMenuRow, TERMINAL_FONT_CHOICES } from "../components/FontMenuRow";
import { FontSizeSliderRow } from "../components/FontSizeSliderRow";

export function TerminalAppearanceSection() {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { isReady, appearance, setTerminalFontSize, terminalFontId, setTerminalFontId } =
    useAppearancePreferences();
  const fontSizeFormat = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const custom = appearance.isTerminalFontSizeCustom;

  const handleToggleCustom = (enabled: boolean) => {
    setTerminalFontSize(enabled ? appearance.terminalFontSize : null);
  };

  return (
    <SettingsSection title={gt({ context: "settings section for the terminal" })`Terminal`}>
      <TerminalAppearancePreview fontSize={appearance.terminalFontSize} />
      <AppearancePreviewSeparator />
      <FontMenuRow
        disabled={!isReady}
        icon="chevron.left.forwardslash.chevron.right"
        label={gt({ context: "settings row for the typeface of the terminal" })`Font`}
        choices={TERMINAL_FONT_CHOICES}
        selected={terminalFontId ?? "code"}
        onSelect={(id) => setTerminalFontId(id === "code" ? null : id)}
      />
      <SettingsSwitchRow
        disabled={!isReady}
        icon="terminal"
        label={gt`Custom font size`}
        onValueChange={handleToggleCustom}
        value={custom}
      />
      {custom ? (
        <FontSizeSliderRow
          disabled={!isReady}
          icon="textformat.size"
          label={gt`Font size`}
          max={MAX_TERMINAL_FONT_SIZE}
          min={MIN_TERMINAL_FONT_SIZE}
          onChange={setTerminalFontSize}
          step={TERMINAL_FONT_SIZE_STEP}
          value={appearance.terminalFontSize}
          valueLabel={gt`${{ size: fontSizeFormat.format(appearance.terminalFontSize) }} pt`}
        />
      ) : null}
    </SettingsSection>
  );
}
