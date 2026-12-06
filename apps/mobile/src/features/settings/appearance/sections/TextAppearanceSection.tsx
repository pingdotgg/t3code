import {
  ChatLineSpacing,
  ChatParagraphSpacing,
  DEFAULT_CHAT_LINE_SPACING,
  DEFAULT_CHAT_PARAGRAPH_SPACING,
} from "@t3tools/contracts/settings";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import type { ComponentProps } from "react";
import { Platform } from "react-native";

import { ListActionRow } from "../../../../components/ui/ListActionRow";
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

interface ChoiceOption<Id extends string> {
  readonly id: Id;
  readonly label: string | Msg;
  /** A typeface name, or a message for detail copy. */
  readonly detail?: string | Msg;
}

const FONT_CHOICES: ReadonlyArray<ChoiceOption<MobileFontId>> = [
  {
    id: "system",
    label: msg({ context: "font choice: the device's own system font" })`System`,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- typeface names are not translated
    detail: Platform.OS === "ios" ? "SF Pro" : "Roboto",
  },
  { id: "dm-sans", label: msg({ context: "font choice: the DM Sans typeface name" })`DM Sans` },
];

const MONO_FONT_CHOICES: ReadonlyArray<ChoiceOption<MobileMonoFontId>> = [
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

const REPLY_SPACING_LABELS: Record<ChatLineSpacing & ChatParagraphSpacing, string | Msg> = {
  default: msg({ context: "reply spacing option" })`Default`,
  relaxed: msg({ context: "reply spacing option" })`Relaxed`,
  spacious: msg({ context: "reply spacing option" })`Spacious`,
};

const LINE_SPACING_CHOICES: ReadonlyArray<ChoiceOption<ChatLineSpacing>> =
  ChatLineSpacing.literals.map((id) => ({ id, label: REPLY_SPACING_LABELS[id] }));

const PARAGRAPH_SPACING_CHOICES: ReadonlyArray<ChoiceOption<ChatParagraphSpacing>> =
  ChatParagraphSpacing.literals.map((id) => ({ id, label: REPLY_SPACING_LABELS[id] }));

function ChoiceMenuRow<Id extends string>(props: {
  readonly disabled: boolean;
  readonly icon: ComponentProps<typeof SettingsRow>["icon"];
  readonly label: string;
  readonly choices: ReadonlyArray<ChoiceOption<Id>>;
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
    setChatLineSpacing,
    setChatParagraphSpacing,
    resetChatReplySpacing,
    fontId,
    setFontId,
    monoFontId,
    setMonoFontId,
    mathRenderingEnabled,
    setMathRenderingEnabled,
  } = useAppearancePreferences();

  const hasCustomReplySpacing =
    appearance.chatLineSpacing !== DEFAULT_CHAT_LINE_SPACING ||
    appearance.chatParagraphSpacing !== DEFAULT_CHAT_PARAGRAPH_SPACING;

  return (
    <SettingsSection title={gt({ context: "settings section for text size" })`Text`}>
      <TextAppearancePreview
        fontSize={appearance.baseFontSize}
        lineSpacing={appearance.chatLineSpacing}
        paragraphSpacing={appearance.chatParagraphSpacing}
      />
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
      <ChoiceMenuRow
        disabled={!isReady}
        icon="arrow.up.and.down.text.horizontal"
        label={gt`Line spacing`}
        choices={LINE_SPACING_CHOICES}
        selected={appearance.chatLineSpacing}
        onSelect={setChatLineSpacing}
      />
      <ChoiceMenuRow
        disabled={!isReady}
        icon="paragraphsign"
        label={gt`Paragraph spacing`}
        choices={PARAGRAPH_SPACING_CHOICES}
        selected={appearance.chatParagraphSpacing}
        onSelect={setChatParagraphSpacing}
      />
      {hasCustomReplySpacing ? (
        <ListActionRow
          disabled={!isReady}
          icon="arrow.uturn.backward"
          label={gt`Reset reply spacing`}
          onPress={resetChatReplySpacing}
        />
      ) : null}
      <ChoiceMenuRow
        disabled={!isReady}
        icon="textformat"
        label={gt({ context: "settings row for the app typeface" })`Font`}
        choices={FONT_CHOICES}
        selected={fontId}
        onSelect={setFontId}
      />
      <ChoiceMenuRow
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
