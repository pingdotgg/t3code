import {
  settingSwitch,
  type SettingAccess,
  type SettingCheckouts,
  type SettingTarget,
} from "@t3tools/client-runtime/setting-switch";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { ComponentProps } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { ScopedToggleRow } from "./controls.tsx";

type BooleanSettingKey = {
  [K in keyof ServerSettings]-?: ServerSettings[K] extends boolean ? K : never;
}[keyof ServerSettings];

/** What a settings page's switches share. */
export interface SettingsPageWrites extends SettingAccess {
  /** With unfinished saves in them, so a switch shows a change at once and takes it back. */
  readonly targets: ReadonlyArray<SettingTarget>;
  /** The same ones without those saves. */
  readonly savedTargets: ReadonlyArray<SettingTarget>;
  readonly checkouts: SettingCheckouts;
  readonly write: (patch: ServerSettingsPatch) => Promise<boolean>;
}

type SettingSwitchProps = Pick<
  ComponentProps<typeof ScopedToggleRow>,
  "icon" | "title" | "description"
> & {
  readonly page: SettingsPageWrites;
  /** Locked for a reason the setting itself does not tell, such as a policy on one of its parts. */
  readonly disabled?: boolean;
} & (
    | { readonly setting: BooleanSettingKey }
    | {
        readonly setting: keyof ServerSettings;
        readonly isOn: (settings: ServerSettings) => boolean;
        readonly patch: (on: boolean) => ServerSettingsPatch;
      }
  );

export function SettingSwitch(props: SettingSwitchProps) {
  const m = useMessages();
  const { page, setting } = props;
  const isOn =
    "isOn" in props ? props.isOn : (settings: ServerSettings) => settings[setting] === true;
  const state = settingSwitch(page.targets, setting, isOn, page, page.checkouts, m);
  const saving = page.targets.some(
    (target, index) => isOn(target.settings) !== isOn(page.savedTargets[index]!.settings),
  );
  return (
    <ScopedToggleRow
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      title={props.title}
      {...(props.description === undefined ? {} : { description: props.description })}
      state={{ ...state, disabled: state.disabled || props.disabled === true }}
      saving={saving}
      onChange={(on) =>
        void page.write(
          "patch" in props ? props.patch(on) : ({ [setting]: on } as ServerSettingsPatch),
        )
      }
    />
  );
}
