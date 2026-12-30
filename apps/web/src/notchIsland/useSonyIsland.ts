import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { sonyIslandEnvironment } from "@t3tools/client-runtime/notch-island";
import { sonyPanel, sonyPanelAtom } from "@t3tools/client-runtime/sony-home-theater";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  acceptsSonyIslandCommand,
  type DesktopNotchIslandChatCommand,
  type DesktopNotchIslandSnapshot,
} from "@t3tools/contracts/ipc";
import { useMessages } from "gt-react";
import { useContext, useEffect } from "react";
import { getClientSettings, updateClientSettings, useClientSettings } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import { useEnvironment } from "../state/environments";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { serverEnvironment } from "../state/server";
import { liveShellEnvironmentIdsAtom } from "../state/shell";

export function useSonyIsland(
  masked: boolean,
  live: ReadonlySet<EnvironmentId>,
): DesktopNotchIslandSnapshot["sony"] {
  const selected = useClientSettings((s) => s.notchSonyEnvironmentId);
  const local = useAtomValue(localEnvironmentIdAtom);
  const environmentId = masked ? null : sonyIslandEnvironment(selected, local, live);
  const environment = useEnvironment(environmentId);
  const address = environment?.serverConfig?.settings.sonySpeakerAddress;
  const canSetup = useAtomValue(serverEnvironment.setupSony.permissionAtom(environmentId));
  const allowed = useAtomValue(serverEnvironment.controlSony.permissionAtom(environmentId));
  const state = useAtomValue(sonyPanelAtom(environmentId));
  const registry = useContext(RegistryContext);
  const m = useMessages();
  const panel =
    environmentId && address !== undefined && allowed && (address || canSetup)
      ? sonyPanel(registry, serverEnvironment, environmentId, address, state, m)
      : null;
  const sony: DesktopNotchIslandSnapshot["sony"] =
    panel && environmentId && address !== undefined
      ? {
          environmentId,
          expectedAddress: address,
          pinned: selected === environmentId,
          setup: canSetup
            ? {
                find: panel.find,
                devices: panel.devices,
                empty: panel.empty,
                field: panel.field,
                hint: panel.hint,
                invalid: panel.invalid,
                enable: panel.enable,
                disable: panel.disable,
              }
            : null,
          playback: panel.playback,
          title:
            environmentId === local && (!selected || selected === local)
              ? panel.title
              : environment?.label || panel.title,
          levels: panel.levels,
          mute: panel.mute,
          busy: panel.busy,
          status: panel.status,
          error: panel.error,
          refresh: panel.refresh,
        }
      : undefined;
  const handle = useStableCallback((command: DesktopNotchIslandChatCommand) => {
    if (
      command.type !== "sony" ||
      !panel ||
      !environmentId ||
      !acceptsSonyIslandCommand(sony, command) ||
      getClientSettings().notchSonyEnvironmentId !== selected ||
      sonyIslandEnvironment(
        selected,
        registry.get(localEnvironmentIdAtom),
        registry.get(liveShellEnvironmentIdsAtom),
      ) !== environmentId ||
      registry.get(serverEnvironment.settingsValueAtom(environmentId))?.sonySpeakerAddress !==
        address ||
      !registry.get(serverEnvironment.controlSony.permissionAtom(environmentId)) ||
      (command.action !== "mac" && registry.get(sonyPanelAtom(environmentId)) !== state)
    )
      return;
    switch (command.action) {
      case "mac":
        void updateClientSettings({ notchMediaControls: true });
        break;
      case "discover":
        void panel.discover();
        break;
      case "manual":
      case "select":
      case "disable": {
        const next = command.action === "disable" ? null : command.address;
        if (next === undefined) return;
        void panel.configure(next, () => {
          if (getClientSettings().notchSonyEnvironmentId !== selected) return;
          if (next && selected !== environmentId)
            void updateClientSettings({ notchSonyEnvironmentId: environmentId });
          if (!next && selected === environmentId)
            void updateClientSettings({ notchSonyEnvironmentId: null });
        });
        break;
      }
      case "activate":
        if (selected !== environmentId)
          void updateClientSettings({ notchSonyEnvironmentId: environmentId });
        break;
      default:
        void panel.run(command.action);
    }
  });
  const visible = sony !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe only while the native controls are visible
  useEffect(
    () => (visible ? window.desktopBridge?.notchIsland?.onChatCommand(handle) : undefined),
    [visible, handle],
  );
  return sony;
}
