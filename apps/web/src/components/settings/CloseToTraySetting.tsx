import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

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
  const [pendingSave, setPendingSave] = useState(false);
  const saveGenerationRef = useRef(0);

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
    if (pendingSave) return;
    const previous = enabled;
    const generation = ++saveGenerationRef.current;
    setEnabled(next);
    setPendingSave(true);
    void bridge
      .setCloseToTray?.(next)
      .catch(() => {
        if (saveGenerationRef.current === generation) setEnabled(previous);
      })
      .finally(() => {
        if (saveGenerationRef.current === generation) setPendingSave(false);
      });
  };

  return (
    <SettingsRow
      {...searchableSetting("close-to-tray")}
      description={gt`When the desktop supports it, closing the window hides T3 Code to the system tray and keeps agents running. Without a tray, close still quits the app. Quit from the tray menu.`}
      control={
        <Switch
          checked={enabled === true}
          disabled={enabled === null || pendingSave}
          onCheckedChange={(checked) => update(Boolean(checked))}
          aria-label={gt`Close to tray`}
        />
      }
    />
  );
}
