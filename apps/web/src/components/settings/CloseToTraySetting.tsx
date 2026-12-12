import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { isMacPlatform } from "../../lib/utils";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

// Windows/Linux only: macOS already keeps the app running after its last window closes.
export function CloseToTraySetting() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const bridge = window.desktopBridge;
  const [enabled, setEnabled] = useState<boolean | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the persisted value from the desktop main process once on mount
  useEffect(() => {
    let cancelled = false;
    void bridge
      ?.getCloseToTray?.()
      .then((value) => {
        if (!cancelled) setEnabled(value);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  if (!bridge?.setCloseToTray || isMacPlatform(navigator.platform)) return null;

  const update = (next: boolean) => {
    const previous = enabled;
    setEnabled(next);
    void bridge.setCloseToTray?.(next).catch(() => setEnabled(previous));
  };

  return (
    <SettingsRow
      {...searchableSetting("close-to-tray")}
      description={gt`Closing the window hides T3 Code to the system tray and keeps agents running. Quit from the tray menu.`}
      control={
        <Switch
          checked={enabled === true}
          disabled={enabled === null}
          onCheckedChange={(checked) => update(Boolean(checked))}
          aria-label={gt`Close to tray`}
        />
      }
    />
  );
}
