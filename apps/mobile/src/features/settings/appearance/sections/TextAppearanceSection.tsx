import type { SandboxNameStyle } from "@t3tools/contracts/sandbox";
import {
  generateSandboxName,
  sandboxNameInRunes,
  type SandboxNameScript,
} from "@t3tools/shared/sandbox/sandboxNames";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import type { ComponentProps } from "react";
import { Platform } from "react-native";

import { Menu } from "../../../../components/ui/Menu";
import type { MobileFontId, MobileMonoFontId } from "../../../../lib/fontFamilies";
import {
  BASE_FONT_SIZE_STEP,
  MAX_BASE_FONT_SIZE,
  MIN_BASE_FONT_SIZE,
} from "../../../../lib/appearancePreferences";
import { SettingsRow } from "../../components/SettingsRow";
import { SettingsSection } from "../../components/SettingsSection";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";
import {
  AppearancePreviewSeparator,
  TextAppearancePreview,
} from "../components/AppearancePreviews";
import { FontSizeSliderRow } from "../components/FontSizeSliderRow";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";

interface MenuChoice<Id extends string> {
  readonly id: Id;
  readonly label: string | Msg;
  /** A typeface name or sample, or a message for detail copy. */
  readonly detail?: string | Msg;
}

const FONT_CHOICES: ReadonlyArray<MenuChoice<MobileFontId>> = [
  {
    id: "system",
    label: msg({ context: "font choice: the device's own system font" })`System`,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- typeface names are not translated
    detail: Platform.OS === "ios" ? "SF Pro" : "Roboto",
  },
  { id: "dm-sans", label: msg({ context: "font choice: the DM Sans typeface name" })`DM Sans` },
];

const MONO_FONT_CHOICES: ReadonlyArray<MenuChoice<MobileMonoFontId>> = [
  {
    id: "system",
    label: msg({ context: "font choice: the device's own system font" })`System`,
    detail: Platform.OS === "ios" ? "SF Mono" : undefined,
  },
  {
    id: "meslo",
    label: msg({ context: "font choice: the MesloLGS NF typeface name" })`MesloLGS NF`,
    detail: msg({
      context: "font choice detail: the font has terminal prompt icons",
    })`Includes Nerd Font symbols`,
  },
];

const SANDBOX_NAME_STYLES: ReadonlyArray<MenuChoice<SandboxNameStyle>> = [
  { id: "adjective-animal", label: msg("Adjective + animal"), detail: generateSandboxName("0") },
  {
    id: "color-noun",
    label: msg("Color + noun"),
    detail: generateSandboxName("0", undefined, "color-noun"),
  },
  { id: "norse", label: msg("Norse"), detail: generateSandboxName("0", undefined, "norse") },
];
const SAMPLE_SANDBOX_NAME = generateSandboxName("0");

const SANDBOX_NAME_SCRIPT_CHOICES: ReadonlyArray<MenuChoice<SandboxNameScript>> = [
  {
    id: "runes",
    label: msg({ context: "choice: show sandbox names in Elder Futhark runes" })`Runes`,
    detail: sandboxNameInRunes(SAMPLE_SANDBOX_NAME),
  },
  {
    id: "latin",
    label: msg({ context: "choice: show sandbox names in the Latin alphabet" })`Latin letters`,
    detail: SAMPLE_SANDBOX_NAME,
  },
];

function MenuChoiceRow<Id extends string>(props: {
  readonly disabled: boolean;
  readonly icon: ComponentProps<typeof SettingsRow>["icon"];
  readonly label: string;
  readonly choices: ReadonlyArray<MenuChoice<Id>>;
  readonly selected: Id;
  readonly onSelect: (id: Id) => void;
}) {
  const m = useMessages();
  const selected = props.choices.find((choice) => choice.id === props.selected);
  return (
    <Menu
      title={props.label}
      actions={props.choices.map((choice) => ({
        id: choice.id,
        title: m(choice.label),
        subtitle: choice.detail === undefined ? undefined : m(choice.detail),
        state: choice.id === props.selected ? ("on" as const) : ("off" as const),
      }))}
      onPressAction={({ nativeEvent }) => {
        const choice = props.choices.find((item) => item.id === nativeEvent.event);
        if (choice) props.onSelect(choice.id);
      }}
    >
      <SettingsRow
        disabled={props.disabled}
        icon={props.icon}
        label={props.label}
        valuePosition="trailing"
        value={selected === undefined ? undefined : m(selected.label)}
      />
    </Menu>
  );
}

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
    mathRenderingEnabled,
    setMathRenderingEnabled,
    sandboxNameStyle,
    setSandboxNameStyle,
    sandboxNameScript,
    setSandboxNameScript,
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
      <MenuChoiceRow
        disabled={!isReady}
        icon="textformat"
        label={gt({ context: "settings row for the app typeface" })`Font`}
        choices={FONT_CHOICES}
        selected={fontId}
        onSelect={setFontId}
      />
      <MenuChoiceRow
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
      <MenuChoiceRow
        disabled={!isReady}
        icon="cube"
        label={gt`Sandbox name style`}
        choices={SANDBOX_NAME_STYLES}
        selected={sandboxNameStyle}
        onSelect={setSandboxNameStyle}
      />
      <MenuChoiceRow
        disabled={!isReady}
        icon="cube"
        label={gt`Sandbox names`}
        choices={SANDBOX_NAME_SCRIPT_CHOICES}
        selected={sandboxNameScript}
        onSelect={setSandboxNameScript}
      />
    </SettingsSection>
  );
}
