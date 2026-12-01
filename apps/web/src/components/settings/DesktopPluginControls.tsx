import type {
  DesktopPluginCapability,
  DesktopPluginTrust,
  PluginInstallation,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const EMPTY_INSTALLATIONS: readonly PluginInstallation[] = [];

export function DesktopPluginControls({
  installed = EMPTY_INSTALLATIONS,
}: {
  installed?: readonly PluginInstallation[];
}) {
  const gt = useGT();
  const [trust, setTrust] = useState<DesktopPluginTrust | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const pending = useRef(false);
  const bridge = window.desktopBridge;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads persisted, device-local trust from the Electron main process
  useEffect(() => {
    let active = true;
    void bridge
      ?.getDesktopPluginTrust?.()
      .then((next) => {
        if (active) setTrust(next);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [bridge]);

  if (!bridge?.setDesktopPluginTrust) return null;
  if (!trust) {
    return error ? (
      <p className="text-body text-error-foreground" role="alert">
        <T>Could not read desktop plugin permissions.</T>
      </p>
    ) : null;
  }
  const capabilities = (["closeToTray", "threadPopout"] as const).filter(
    (capability) =>
      trust[capability] ||
      installed.some(
        ({ enabled, manifest }) => enabled && manifest.contributes?.desktop?.[capability] === true,
      ),
  );
  if (capabilities.length === 0) return null;

  async function update(capability: DesktopPluginCapability, allowed: boolean) {
    if (pending.current || !bridge?.setDesktopPluginTrust) return;
    pending.current = true;
    setBusy(true);
    setError(false);
    try {
      const next = await bridge.setDesktopPluginTrust(capability, allowed);
      if (next) setTrust(next);
    } catch {
      setError(true);
    }
    pending.current = false;
    setBusy(false);
  }

  return (
    <SettingsSection title={gt("Desktop plugin permissions")}>
      {capabilities.map((capability) => (
        <SettingsRow
          key={capability}
          title={
            capability === "closeToTray" ? gt("Close to system tray") : gt("Pop-out thread windows")
          }
          description={
            trust[capability]
              ? gt("Allowed on this device")
              : gt("Permission applies to this desktop app.")
          }
          control={
            <Button
              size="xs"
              variant="secondary"
              disabled={busy}
              onClick={() => void update(capability, !trust[capability])}
            >
              {trust[capability] ? <T>Revoke permission</T> : <T>Allow on this device</T>}
            </Button>
          }
        />
      ))}
      {error && (
        <p className="px-4 py-3 text-body text-error-foreground" role="alert">
          <T>Could not update desktop plugin permission.</T>
        </p>
      )}
    </SettingsSection>
  );
}
