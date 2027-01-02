import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { settingAvailability, settingSwitchTargets } from "@t3tools/client-runtime/setting-switch";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { ComponentProps } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { ScopedToggleRow } from "./controls.tsx";
import type { ScopedSettings } from "./useScopedSettingsTargets.ts";

type BooleanSettingKey = {
  [K in keyof ServerSettings]-?: ServerSettings[K] extends boolean ? K : never;
}[keyof ServerSettings];

/** One setting of a settings page, for everything the Settings filter selects. */
export function SettingSwitch(
  props: Pick<ComponentProps<typeof ScopedToggleRow>, "icon" | "title" | "description"> & {
    readonly page: ScopedSettings;
    /** The page's targets that offer the setting, when not all of them do. */
    readonly targets?: ScopedSettings["targets"];
    /** Why a target can't turn it on. Turning it off still works there. */
    readonly denied?: (target: ScopedSettings["targets"][number]) => string | undefined;
    /** Asks before turning it on, on the environments it names. */
    readonly confirmOn?: (environments: ReadonlyArray<string>, turnOn: () => void) => void;
  } & (
      | { readonly setting: BooleanSettingKey }
      | {
          readonly setting: keyof ServerSettings;
          readonly isOn: (settings: ServerSettings) => boolean;
          readonly patch: (on: boolean) => ServerSettingsPatch;
        }
    ),
) {
  const m = useMessages();
  const { page, setting, confirmOn, denied } = props;
  const targets = props.targets ?? page.targets;
  const state = scopedSwitch(
    settingSwitchTargets(
      targets,
      [setting],
      "isOn" in props ? props.isOn : (settings) => settings[setting] === true,
      page.access,
      m,
      denied,
    ),
    m,
  );
  return (
    <ScopedToggleRow
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      title={props.title}
      {...(props.description === undefined ? {} : { description: props.description })}
      state={state}
      saving={false}
      onChange={(on) => {
        const open = settingAvailability(targets, [setting], page.access, m).targets.filter(
          (target) => !on || denied?.(target) === undefined,
        );
        const save = () =>
          void page.write(
            "patch" in props ? props.patch(on) : ({ [setting]: on } as ServerSettingsPatch),
            open,
          );
        if (!on || confirmOn === undefined) return save();
        confirmOn(
          open.map(({ environment }) => environment.label),
          save,
        );
      }}
    />
  );
}
