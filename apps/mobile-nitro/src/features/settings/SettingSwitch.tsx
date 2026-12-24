import {
  settingSwitch,
  type SettingAccess,
  type SettingCheckouts,
  type SettingTarget,
} from "@t3tools/client-runtime/setting-switch";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { type ComponentProps, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { ScopedToggleRow } from "./controls.tsx";

type BooleanSettingKey = {
  [K in keyof ServerSettings]-?: ServerSettings[K] extends boolean ? K : never;
}[keyof ServerSettings];

/** What a settings page's switches share: the targets it saves to, and its one write at a time. */
export interface SettingsPageWrites extends SettingAccess {
  /** Identifies the targets, so a change of filter drops what was picked for the old ones. */
  readonly scope: string;
  readonly targets: ReadonlyArray<SettingTarget>;
  readonly checkouts: SettingCheckouts;
  readonly saving: boolean;
  /** Counts the writes that failed somewhere. */
  readonly failures: number;
  /** False when nothing was sent. */
  readonly write: (patch: ServerSettingsPatch) => boolean;
}

/**
 * What was just picked in a row. It shows until every environment reports it back, one refuses it,
 * or the page shows others.
 */
export function usePicked<Value>(page: SettingsPageWrites, reported: (value: Value) => boolean) {
  const [picked, setPicked] = useState<{
    readonly value: Value;
    readonly scope: string;
    readonly failures: number;
  } | null>(null);
  if (
    picked !== null &&
    (picked.scope !== page.scope ||
      (!page.saving && (picked.failures !== page.failures || reported(picked.value))))
  ) {
    setPicked(null);
  }
  return {
    picked: picked === null ? null : picked.value,
    pick: (value: Value, patch: ServerSettingsPatch) => {
      if (page.write(patch)) setPicked({ value, scope: page.scope, failures: page.failures });
    },
  };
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
  const state = settingSwitch(
    props.targets ?? page.targets,
    setting,
    "isOn" in props ? props.isOn : (settings) => settings[setting] === true,
    page,
    page.checkouts,
    m,
  );
  const { picked, pick } = usePicked<boolean>(page, (on) => state.writes(on).length === 0);
  return (
    <ScopedToggleRow
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      title={props.title}
      {...(props.description === undefined ? {} : { description: props.description })}
      state={{ ...state, disabled: state.disabled || page.saving || props.disabled === true }}
      pending={picked === null ? null : { on: picked, busy: page.saving }}
      onChange={(on) =>
        pick(on, "patch" in props ? props.patch(on) : ({ [setting]: on } as ServerSettingsPatch))
      }
    />
  );
}
