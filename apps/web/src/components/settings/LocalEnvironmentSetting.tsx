import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useMessages, useGT } from "gt-react";
import { useState } from "react";

import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import { Switch } from "../ui/switch";
import { RestartConfirmDialog } from "./RestartConfirmDialog";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

// Toggling relaunches desktop; the switch reflects startup state.
export function LocalEnvironmentSetting() {
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const setEnabled = window.desktopBridge?.setLocalEnvironmentEnabled;
  const [enabled] = useState(() => !isLocalEnvironmentDisabled());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!setEnabled) return null;

  const applyChange = async () => {
    setIsUpdating(true);
    setError(null);
    try {
      await setEnabled(!enabled);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? (thrownErrorMessage(cause, m) ?? cause.message)
          : gt`Couldn't change this setting.`,
      );
      setIsUpdating(false);
    }
  };

  return (
    <>
      <SettingsRow
        {...searchableSetting("local-environment")}
        description={
          enabled
            ? gt`Run agents on this computer. Turn off to use T3 Code only with remote environments.`
            : gt`Turned off. Agents only run in remote environments.`
        }
        control={
          <Switch
            checked={enabled}
            disabled={isUpdating}
            onCheckedChange={() => setConfirmOpen(true)}
            aria-label={gt`Local environment`}
          />
        }
      />
      <RestartConfirmDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          setConfirmOpen(open);
          if (!open) setError(null);
        }}
        isUpdating={isUpdating}
        error={error}
        title={enabled ? gt`Turn off local environment?` : gt`Turn on local environment?`}
        description={
          enabled
            ? gt`T3 Code will restart without running a server on this computer. Any agents and terminals running here will stop, and other devices will no longer be able to connect to this computer. Your projects, history, and remote environments are unaffected.`
            : gt`T3 Code will restart and start running a server on this computer again.`
        }
        confirmLabel={enabled ? gt`Restart and turn off` : gt`Restart and turn on`}
        confirmVariant={enabled ? "destructive" : "default"}
        onConfirm={() => void applyChange()}
      />
    </>
  );
}
