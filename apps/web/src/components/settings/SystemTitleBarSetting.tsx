import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useMessages, T, useGT } from "gt-react";
import { useState } from "react";

import { Switch } from "../ui/switch";
import { RestartConfirmDialog } from "./RestartConfirmDialog";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

// Toggling relaunches desktop; the switch reflects startup state.
export function SystemTitleBarSetting() {
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const bridge = window.desktopBridge;
  const setEnabled = bridge?.getClientPlatform() === "linux" ? bridge.setSystemTitleBar : undefined;
  const [enabled] = useState(() => bridge?.getSystemTitleBar?.() === true);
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
        {...searchableSetting("system-title-bar")}
        description={gt`Use your desktop's window frame and buttons instead of T3 Code's. Turn on if your window manager adds its own title bar.`}
        control={
          <Switch
            checked={enabled}
            disabled={isUpdating}
            onCheckedChange={() => setConfirmOpen(true)}
            aria-label={gt`Use system title bar`}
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
        title={enabled ? gt`Turn off system title bar?` : gt`Turn on system title bar?`}
        description={
          <T>
            T3 Code will restart to apply this change. Any agents and terminals running on this
            computer will stop.
          </T>
        }
        confirmLabel={<T>Restart now</T>}
        onConfirm={() => void applyChange()}
      />
    </>
  );
}
