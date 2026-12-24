import {
  settingSwitch,
  type SettingAccess,
  type SettingCheckouts,
  type SettingTarget,
} from "@t3tools/client-runtime/setting-switch";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { ComponentProps } from "react";

import { useSaving } from "../../lib/useSaving.ts";
import { useMessages } from "../../i18n/messages.ts";
import { ScopedToggleRow } from "./controls.tsx";

type BooleanSettingKey = {
  [K in keyof ServerSettings]-?: ServerSettings[K] extends boolean ? K : never;
}[keyof ServerSettings];

/** What a settings page's switches share. */
export interface SettingsPageWrites extends SettingAccess {
  /** With unfinished saves in them, so a switch shows a change at once and takes it back. */
  readonly targets: ReadonlyArray<SettingTarget>;
  readonly checkouts: SettingCheckouts;
  readonly write: (patch: ServerSettingsPatch) => Promise<boolean>;
}

type SettingSwitchProps = Pick<
  ComponentProps<typeof ScopedToggleRow>,
  "icon" | "title" | "description"
> & {
  readonly page: SettingsPageWrites;
  /** The targets that have the setting, when not all of the page's do. */
  readonly targets?: ReadonlyArray<SettingTarget>;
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
  const { saving, track } = useSaving();
  const state = settingSwitch(
    props.targets ?? page.targets,
    setting,
    "isOn" in props ? props.isOn : (settings) => settings[setting] === true,
    page,
    page.checkouts,
    m,
  );
  return (
    <ScopedToggleRow
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      title={props.title}
      {...(props.description === undefined ? {} : { description: props.description })}
      state={{ ...state, disabled: state.disabled || props.disabled === true }}
      saving={saving}
      onChange={(on) =>
        track(
          page.write(
            "patch" in props ? props.patch(on) : ({ [setting]: on } as ServerSettingsPatch),
          ),
        )
      }
    />
  );
}
