import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { sonyPanel, sonyPanelAtom } from "@t3tools/client-runtime/sony-home-theater";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopNotchIslandChatCommand,
  DesktopNotchIslandSnapshot,
} from "@t3tools/contracts/ipc";
import { useMessages } from "gt-react";
import { useContext, useEffect } from "react";
import { useClientSettings } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import { useEnvironment } from "../state/environments";
import { serverEnvironment } from "../state/server";

export function useSonyIsland(
  masked: boolean,
  live: ReadonlySet<EnvironmentId>,
): DesktopNotchIslandSnapshot["sony"] {
  const selected = useClientSettings((s) => s.notchSonyEnvironmentId);
  const environmentId = !masked && selected && live.has(selected) ? selected : null;
  const address = useEnvironment(environmentId)?.serverConfig?.settings.sonySpeakerAddress;
  const allowed = useAtomValue(serverEnvironment.controlSony.permissionAtom(environmentId));
  const state = useAtomValue(sonyPanelAtom(environmentId));
  const registry = useContext(RegistryContext);
  const m = useMessages();
  const panel =
    environmentId && address && allowed
      ? sonyPanel(registry, serverEnvironment, environmentId, address, state, m)
      : null;
  const handle = useStableCallback((command: DesktopNotchIslandChatCommand) => {
    if (
      command.type === "sony" &&
      command.environmentId === environmentId &&
      command.expectedAddress === address
    ) {
      void panel?.run(command.action);
    }
  });
  const visible = panel !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe only while the native controls are visible
  useEffect(
    () => (visible ? window.desktopBridge?.notchIsland?.onChatCommand(handle) : undefined),
    [visible, handle],
  );
  if (!panel || !address || !environmentId) return undefined;
  const { title, levels, mute, busy, status, error, refresh } = panel;
  return {
    environmentId,
    expectedAddress: address,
    title,
    levels,
    mute,
    busy,
    status,
    error,
    refresh,
  };
}
