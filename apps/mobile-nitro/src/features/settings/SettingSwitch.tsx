import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { settingSwitchTargets } from "@t3tools/client-runtime/setting-switch";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { type ComponentProps, useState } from "react";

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
  const { page, setting } = props;
  const scope = page.targets
    .map(({ environment, projectId }) => `${environment.environmentId}:${projectId}`)
    .join(",");
  const [picked, setPicked] = useState<{
    readonly on: boolean;
    readonly busy: boolean;
    readonly scope: string;
  } | null>(null);
  const state = scopedSwitch(
    settingSwitchTargets(
      page.targets,
      setting,
      "isOn" in props ? props.isOn : (settings) => settings[setting] === true,
      page.access,
    ),
    m,
  );
  // Keeps showing what was picked until every environment reports it back, or others are selected.
  if (
    picked !== null &&
    (picked.scope !== scope || (!picked.busy && state.writes(picked.on).length === 0))
  ) {
    setPicked(null);
  }
  const pending = picked?.scope === scope ? picked : null;
  const save = async (on: boolean) => {
    const pick = { on, busy: true, scope };
    setPicked(pick);
    const saved = await page.write(
      "patch" in props ? props.patch(on) : ({ [setting]: on } as ServerSettingsPatch),
    );
    setPicked((now) => (now !== pick ? now : saved ? { ...pick, busy: false } : null));
  };
  return (
    <ScopedToggleRow
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      title={props.title}
      {...(props.description === undefined ? {} : { description: props.description })}
      state={pending === null ? state : { ...state, value: pending.on, mixed: false, note: null }}
      saving={pending?.busy === true}
      onChange={(on) => void save(on)}
    />
  );
}
