import type { CSSProperties } from "react";
import { useState } from "react";
import { PlusIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE,
  DEFAULT_UNIFIED_SETTINGS,
  type EnvironmentIdentificationMode,
  MAX_APPEARANCE_CONTRAST,
  MAX_GLASS_OPACITY,
  MAX_PANEL_ANIMATION_DURATION_MS,
  MIN_APPEARANCE_CONTRAST,
  MIN_GLASS_OPACITY,
  MIN_PANEL_ANIMATION_DURATION_MS,
} from "@t3tools/contracts/settings";
import {
  resolveSidebarStageBackdropVariant,
  type SidebarStageBackdropVariant,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { useCustomThemes } from "../../hooks/useCustomThemes";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { useTheme } from "../../hooks/useTheme";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { LayoutSettings } from "./LayoutSettings";
import { DitheringPreview } from "./DitheringPreview";
import { ColorSchemePicker, ThemeLibrary } from "./ThemeSettings";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { PanelAnimationsPreview } from "./PanelAnimationsPreview";
import {
  FontSmoothingRow,
  SeparateFontsRow,
  TypographySection,
  useSeparateFonts,
} from "./TypographySettings";
import { isMacPlatform } from "../../lib/utils";

const ENVIRONMENT_IDENTIFICATION_LABELS: Record<EnvironmentIdentificationMode, string> = {
  artwork: msg("Artwork"),
  "nightly-artwork": msg("Nightly artwork"),
  "dev-artwork": msg("Dev artwork"),
  pill: msg("Version pill"),
  none: msg("None"),
};

// The default "artwork" follows the running channel, so it is labeled as that channel's art,
// or as "None" on Latest. The other channel's art is offered as a fixed choice.
function environmentIdentificationOptions(
  stageVariant: SidebarStageBackdropVariant | null,
): ReadonlyArray<readonly [EnvironmentIdentificationMode, string]> {
  if (stageVariant === "dev") {
    return [
      ["artwork", msg("Dev artwork")],
      ["nightly-artwork", msg("Nightly artwork")],
      ["pill", msg("Version pill")],
      ["none", msg("None")],
    ];
  }
  if (stageVariant === "nightly") {
    return [
      ["artwork", msg("Nightly artwork")],
      ["dev-artwork", msg("Dev artwork")],
      ["pill", msg("Version pill")],
      ["none", msg("None")],
    ];
  }
  return [
    ["artwork", msg("None")],
    ["nightly-artwork", msg("Nightly artwork")],
    ["dev-artwork", msg("Dev artwork")],
  ];
}

export function AppearanceSettingsPanel() {
  const subsection = useSettingsSubsection();
  const searchableSetting = useSearchableSetting();
  const {
    appearanceMode,
    refreshTheme,
    resolvedTheme,
    setAppearanceMode,
    setTheme,
    setThemeHalf,
    theme,
    themeHalves,
  } = useTheme();
  const gt = useGT();
  const m = useMessages();
  const customThemes = useCustomThemes();
  const [isImportThemeOpen, setIsImportThemeOpen] = useState(false);
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const separateFonts = useSeparateFonts();
  const hasFontSmoothing = isMacPlatform(navigator.platform);
  const environmentStageLabel = useEnvironmentStageLabel();
  const environmentStageVariant = resolveSidebarStageBackdropVariant(environmentStageLabel);
  const environmentIdentificationOptionList =
    environmentIdentificationOptions(environmentStageVariant);
  const environmentIdentificationLabel = m(
    environmentIdentificationOptionList.find(
      ([value]) => value === settings.environmentIdentificationMode,
    )?.[1] ?? ENVIRONMENT_IDENTIFICATION_LABELS[settings.environmentIdentificationMode],
  );
  const effectiveEnvironmentIdentificationMode = useEnvironmentIdentificationMode();
  const themeHidesEnvironmentArtwork =
    effectiveEnvironmentIdentificationMode === "pill" &&
    resolveSidebarStageBackdropVariant(
      environmentStageLabel,
      settings.environmentIdentificationMode,
    ) !== null;
  const environmentIdentificationDescription = themeHidesEnvironmentArtwork
    ? environmentStageVariant
      ? gt`Only built-in themes show artwork, so this theme shows the version pill.`
      : gt`Only built-in themes show artwork.`
    : environmentStageVariant
      ? gt`How Dev and Nightly environments look different.`
      : gt`Show Dev or Nightly artwork in the sidebar header.`;
  const advancedChanged = [
    settings.panelAnimationDurationMs !== DEFAULT_UNIFIED_SETTINGS.panelAnimationDurationMs
      ? searchableSetting("panel-animations").title
      : null,
    settings.environmentIdentificationMode !== DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE
      ? searchableSetting("environment-identification").title
      : null,
    separateFonts.enabled ? searchableSetting("separate-fonts").title : null,
    hasFontSmoothing && settings.fontSmoothing !== DEFAULT_UNIFIED_SETTINGS.fontSmoothing
      ? searchableSetting("font-smoothing").title
      : null,
  ].filter((title) => title !== null);

  return (
    <SettingsPageContainer
      action={
        <Button size="sm" variant="outline" onClick={() => setIsImportThemeOpen(true)}>
          <PlusIcon />
          <T>Add theme</T>
        </Button>
      }
    >
      <SettingsSection
        id="appearance"
        title={searchableSetting("color-scheme").title}
        variant="plain"
        hideTitle
      >
        <ColorSchemePicker
          mode={appearanceMode}
          onModeChange={setAppearanceMode}
          theme={theme}
          themeHalves={themeHalves}
        />
      </SettingsSection>

      <SettingsSection {...searchableSetting("theme")} variant="plain">
        <ThemeLibrary
          appearanceMode={appearanceMode}
          customThemes={customThemes}
          initialAppearance={resolvedTheme}
          refreshTheme={refreshTheme}
          isImportOpen={isImportThemeOpen}
          setTheme={setTheme}
          setThemeHalf={setThemeHalf}
          theme={theme}
          themeHalves={themeHalves}
          onImportOpenChange={setIsImportThemeOpen}
        />
      </SettingsSection>

      <LayoutSettings />

      <TypographySection separate={separateFonts.enabled} />

      <SettingsSection {...subsection("appearance-interface")}>
        <SettingsRow
          {...searchableSetting("setting-appearance-contrast")}
          description={gt`How strongly colors and borders stand out.`}
          resetAction={
            settings.appearanceContrast !== DEFAULT_UNIFIED_SETTINGS.appearanceContrast ? (
              <SettingResetButton
                ariaLabel={gt`Reset contrast to default`}
                onClick={() =>
                  updateSettings({
                    appearanceContrast: DEFAULT_UNIFIED_SETTINGS.appearanceContrast,
                  })
                }
              />
            ) : null
          }
          control={
            <SettingSlider
              id="appearance-contrast"
              label={gt`Contrast`}
              max={MAX_APPEARANCE_CONTRAST}
              min={MIN_APPEARANCE_CONTRAST}
              onChange={(appearanceContrast) => updateSettings({ appearanceContrast })}
              step={5}
              unit="%"
              value={settings.appearanceContrast}
            />
          }
        />
        <SettingsRow
          {...searchableSetting("setting-glass-opacity")}
          description={gt`How solid menus, dialogs and the composer look.`}
          resetAction={
            settings.glassOpacity !== DEFAULT_UNIFIED_SETTINGS.glassOpacity ? (
              <SettingResetButton
                ariaLabel={gt`Reset glass opacity to default`}
                onClick={() =>
                  updateSettings({ glassOpacity: DEFAULT_UNIFIED_SETTINGS.glassOpacity })
                }
              />
            ) : null
          }
          control={
            <SettingSlider
              id="glass-opacity"
              label={gt`Glass opacity`}
              max={MAX_GLASS_OPACITY}
              min={MIN_GLASS_OPACITY}
              onChange={(glassOpacity) => updateSettings({ glassOpacity })}
              step={5}
              unit="%"
              value={settings.glassOpacity}
            />
          }
        />
        <SettingsRow
          {...searchableSetting("dithering")}
          description={gt`Draw charts, meters and loading images in fine dots. Off, they are smooth.`}
          resetAction={
            settings.usageDither !== DEFAULT_UNIFIED_SETTINGS.usageDither ? (
              <SettingResetButton
                ariaLabel={gt`Reset dithering to default`}
                onClick={() =>
                  updateSettings({ usageDither: DEFAULT_UNIFIED_SETTINGS.usageDither })
                }
              />
            ) : null
          }
          control={
            <div className="flex items-center gap-4">
              <DitheringPreview dither={settings.usageDither} />
              <Switch
                checked={settings.usageDither}
                onCheckedChange={(usageDither) => updateSettings({ usageDither })}
                aria-label={gt`Dithering`}
              />
            </div>
          }
        />
      </SettingsSection>

      <SettingsSection
        {...subsection("appearance-advanced")}
        collapsible
        summary={
          advancedChanged.length > 0
            ? gt`Changed: ${{ settings: advancedChanged.join(", ") }}`
            : undefined
        }
      >
        <SeparateFontsRow
          checked={separateFonts.enabled}
          onCheckedChange={separateFonts.setEnabled}
        />
        {hasFontSmoothing ? <FontSmoothingRow /> : null}
        <SettingsRow
          {...searchableSetting("panel-animations")}
          description={gt`How fast panels open and close.`}
          control={
            <>
              <PanelAnimationsPreview durationMs={settings.panelAnimationDurationMs} />
              <SettingSlider
                id="panel-animation-duration"
                label={gt`Panel animation duration`}
                max={MAX_PANEL_ANIMATION_DURATION_MS}
                min={MIN_PANEL_ANIMATION_DURATION_MS}
                onChange={(panelAnimationDurationMs) =>
                  updateSettings({ panelAnimationDurationMs })
                }
                step={25}
                unit=" ms"
                value={settings.panelAnimationDurationMs}
              />
            </>
          }
          resetAction={
            settings.panelAnimationDurationMs !==
            DEFAULT_UNIFIED_SETTINGS.panelAnimationDurationMs ? (
              <SettingResetButton
                ariaLabel={gt`Reset panel animations to default`}
                onClick={() =>
                  updateSettings({
                    panelAnimationDurationMs: DEFAULT_UNIFIED_SETTINGS.panelAnimationDurationMs,
                  })
                }
              />
            ) : null
          }
        />
        <SettingsRow
          {...searchableSetting("environment-identification")}
          description={environmentIdentificationDescription}
          resetAction={
            settings.environmentIdentificationMode !== DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE ? (
              <SettingResetButton
                ariaLabel={gt`Reset environment identification to default`}
                onClick={() =>
                  updateSettings({
                    environmentIdentificationMode: DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.environmentIdentificationMode}
              onValueChange={(value) => {
                const option = environmentIdentificationOptionList.find(
                  ([optionValue]) => optionValue === value,
                );
                if (option) updateSettings({ environmentIdentificationMode: option[0] });
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Environment identification`}>
                <SelectValue>{environmentIdentificationLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {environmentIdentificationOptionList.map(([value, label]) => (
                  <SelectItem hideIndicator key={value} value={value}>
                    {m(label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function SettingSlider({
  id,
  label,
  min,
  max,
  step,
  unit,
  value,
  onChange,
}: {
  readonly id: string;
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  /** Follows the number, with its own space when it needs one. */
  readonly unit: string;
  readonly value: number;
  readonly onChange: (value: number) => void;
}) {
  const ratio = (value - min) / (max - min);
  return (
    <div className="flex w-full items-center gap-3 @min-[32rem]/settings-row:w-52">
      <input
        aria-label={label}
        className="settings-slider min-w-0 flex-1"
        id={id}
        max={max}
        min={min}
        onChange={(event) => {
          const next = Number(event.currentTarget.value);
          if (Number.isInteger(next) && next >= min && next <= max) onChange(next);
        }}
        step={step}
        style={
          {
            "--settings-slider-progress": `${ratio * 100}%`,
            "--settings-slider-fill-offset": `${0.5 - ratio}rem`,
          } as CSSProperties
        }
        type="range"
        value={value}
      />
      <output className="w-12 shrink-0 text-end text-xs tabular-nums text-foreground" htmlFor={id}>
        {`${value}${unit}`}
      </output>
    </div>
  );
}
