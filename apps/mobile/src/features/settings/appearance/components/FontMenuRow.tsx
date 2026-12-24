import { msg, useMessages, type Msg } from "gt-react-native";
import type { ComponentProps } from "react";
import { Platform } from "react-native";

import { Menu } from "../../../../components/ui/Menu";
import type {
  MobileFontId,
  MobileMonoFontId,
  MobilePromptFontId,
} from "../../../../lib/fontFamilies";
import { SettingsRow } from "../../components/SettingsRow";

interface FontChoice<Id extends string> {
  readonly id: Id;
  readonly label: string | Msg;
  /** A typeface name, or a message for detail copy. */
  readonly detail?: string | Msg;
}

export const FONT_CHOICES: ReadonlyArray<FontChoice<MobileFontId>> = [
  {
    id: "system",
    label: msg({ context: "font choice: the device's own system font" })`System`,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- typeface names are not translated
    detail: Platform.OS === "ios" ? "SF Pro" : "Roboto",
  },
  { id: "dm-sans", label: msg({ context: "font choice: the DM Sans typeface name" })`DM Sans` },
];

export const MONO_FONT_CHOICES: ReadonlyArray<FontChoice<MobileMonoFontId>> = [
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

/** "app" follows the app font. */
export const PROMPT_FONT_CHOICES: ReadonlyArray<FontChoice<MobilePromptFontId | "app">> = [
  { id: "app", label: msg({ context: "font choice: the same font as the app" })`App font` },
  ...FONT_CHOICES,
  {
    id: "meslo",
    label: msg({ context: "font choice: the MesloLGS NF typeface name" })`MesloLGS NF`,
  },
];

/** "code" follows the monospace font. */
export const TERMINAL_FONT_CHOICES: ReadonlyArray<FontChoice<MobileMonoFontId | "code">> = [
  {
    id: "code",
    label: msg({ context: "font choice: the same font as code" })`Monospace font`,
  },
  ...MONO_FONT_CHOICES,
];

export function FontMenuRow<Id extends string>(props: {
  readonly disabled: boolean;
  readonly icon: ComponentProps<typeof SettingsRow>["icon"];
  readonly label: string;
  readonly choices: ReadonlyArray<FontChoice<Id>>;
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
