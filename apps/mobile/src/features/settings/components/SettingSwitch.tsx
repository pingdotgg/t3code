import {
  settingBlockedReason,
  settingSwitch,
  type SettingCheckouts,
  type SettingTarget,
} from "@t3tools/client-runtime/setting-switch";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useMessages } from "gt-react-native";
import { type ComponentProps, useState } from "react";

import { ScopedSwitchRow } from "../../../components/ui/ScopedSwitchRow";

type BooleanSettingKey = {
  [K in keyof ServerSettings]-?: ServerSettings[K] extends boolean ? K : never;
}[keyof ServerSettings];

/** What a settings page's switches share: the targets it saves to, and its one write at a time. */
export interface SettingsPageWrites {
  /** Identifies the targets, so a change of filter drops what was picked for the old ones. */
  readonly scope: string;
  readonly targets: ReadonlyArray<SettingTarget>;
  readonly checkouts: SettingCheckouts;
  readonly projectSelected: boolean;
  readonly canWrite: (environmentId: EnvironmentId) => boolean;
  readonly saving: boolean;
  /** Counts the writes that failed somewhere. */
  readonly failures: number;
  /** False when nothing was sent. */
  readonly write: (patch: ServerSettingsPatch) => boolean;
}

type SettingSwitchProps = Pick<
  ComponentProps<typeof ScopedSwitchRow>,
  "icon" | "label" | "description"
> & {
  readonly page: SettingsPageWrites;
  /** The targets that have the setting, when not all of the page's do. */
  readonly targets?: ReadonlyArray<SettingTarget>;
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
  const [picked, setPicked] = useState<{
    readonly on: boolean;
    readonly scope: string;
    readonly failures: number;
  } | null>(null);
  const state = settingSwitch(
    props.targets ?? page.targets,
    "isOn" in props ? props.isOn : (settings) => settings[setting] === true,
    settingBlockedReason(page.targets, setting, page),
    page.checkouts,
    m,
  );
  // Keeps showing what was picked until every environment reports it back, or one refuses it.
  if (
    picked !== null &&
    (picked.scope !== page.scope ||
      (!page.saving && (picked.failures !== page.failures || state.writes(picked.on).length === 0)))
  ) {
    setPicked(null);
  }
  return (
    <ScopedSwitchRow
      icon={props.icon}
      label={props.label}
      description={props.description}
      state={{ ...state, disabled: state.disabled || page.saving }}
      pending={picked === null ? null : { on: picked.on, busy: page.saving }}
      onChange={(on) => {
        const patch =
          "patch" in props ? props.patch(on) : ({ [setting]: on } as ServerSettingsPatch);
        if (page.write(patch)) setPicked({ on, scope: page.scope, failures: page.failures });
      }}
    />
  );
}
