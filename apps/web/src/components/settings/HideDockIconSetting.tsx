import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { isMacPlatform } from "../../lib/utils";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function HideDockIconSetting() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
  const [checked, setChecked] = useState(() => bridge?.getHideDockIcon?.() === true);
  const [isPending, setIsPending] = useState(false);

  if (!isElectron || !isMacPlatform || !bridge?.getHideDockIcon || !bridge.setHideDockIcon) {
    return null;
  }

  const handleCheckedChange = async (nextChecked: boolean) => {
    setIsPending(true);
    setChecked(nextChecked);
    try {
      await bridge.setHideDockIcon?.(nextChecked);
      setChecked(bridge.getHideDockIcon?.() === true);
    } catch (error) {
      setChecked(bridge.getHideDockIcon?.() === true);
      toastManager.add({
        type: "error",
        title: gt`Could not update Dock icon setting`,
        description: thrownErrorMessage(error) ?? gt`An unexpected error occurred.`,
      });
    }
    setIsPending(false);
  };

  return (
    <SettingsRow
      {...setting("hide-dock-icon")}
      description={
        <T>Show T3 Code in the macOS menu bar and hide it from the Dock and App Switcher.</T>
      }
      control={
        <Switch
          checked={checked}
          disabled={isPending}
          onCheckedChange={(value) => {
            void handleCheckedChange(Boolean(value));
          }}
          aria-label={gt`Hide Dock icon`}
        />
      }
    />
  );
}
