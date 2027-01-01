import {
  environmentWriteFailure,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import {
  PHONE_ALERT_HOLD_DESCRIPTION,
  phoneAlertHoldTargets,
} from "@t3tools/client-runtime/phone-alert-hold";
import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { useMessages } from "gt-react";
import { useState } from "react";

import { usePrimaryCloudLinkState } from "../../cloud/cloudLinkState";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** One switch for every environment that publishes activity to phones. */
export function PhoneAlertHoldSetting() {
  const m = useMessages();
  const row = useSearchableSetting()("phone-alert-hold");
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const publishes = usePrimaryCloudLinkState().data?.publishAgentActivity === true;
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState<boolean | null>(null);
  const targets = phoneAlertHoldTargets(
    environments,
    (id) => writable.has(id),
    publishes ? primaryEnvironmentId : null,
  );
  if (targets.length === 0) return null;
  const state = scopedSwitch(targets, m);
  const save = async (on: boolean) => {
    setSaving(on);
    const outcome = await writeToEnvironments(state.writes(on), ({ environmentId }) =>
      updateSettings({ environmentId, input: { patch: { holdPhoneAlertsAtComputer: on } } }),
    );
    setSaving(null);
    const failure = environmentWriteFailure(outcome, m);
    if (failure !== null) {
      toastManager.add({ type: "error", title: failure.title, description: failure.message });
    }
  };
  return (
    <SettingsRow
      {...row}
      description={m(PHONE_ALERT_HOLD_DESCRIPTION)}
      status={state.note}
      control={
        <Switch
          checked={saving ?? state.value}
          mixed={saving === null && state.mixed}
          disabled={state.disabled || saving !== null}
          onCheckedChange={(on) => void save(on)}
          aria-label={row.title}
        />
      }
    />
  );
}
