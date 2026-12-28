// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import { useAtomValue } from "@effect/atom-react";
import { buildNotchIslandSnapshot } from "@t3tools/client-runtime/notch-island";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { useEffect } from "react";
import { useProjects, useQuietThreadShells } from "../state/entities";
import { useDesktopTools, loadDesktopTools } from "../desktopTools";
import { useSnoozeWakeClock } from "../components/Sidebar.logic";
import { liveShellEnvironmentIdsAtom } from "../state/shell";
import { accessEnvironmentsAtom } from "../components/settings/accessEnvironments";
import { environmentCatalog } from "../connection/catalog";
import { createLocalKeepAliveEnvironmentIdsAtom, environmentThreadShells } from "../state/threads";
import { useBroadcastModeEnabled } from "../hooks/useBroadcastMode";
import { useClientSettings } from "../hooks/useSettings";
import { useSonyIsland } from "./useSonyIsland";
import { NotchIslandChatBridge } from "./NotchIslandChatBridge";

const localIdsAtom = createLocalKeepAliveEnvironmentIdsAtom(environmentCatalog.catalogValueAtom);

function KeepAwakeActivity() {
  const local = useAtomValue(localIdsAtom);
  const remote = useAtomValue(accessEnvironmentsAtom, (environments) =>
    environments.some(
      (env) =>
        env.online &&
        (!local.includes(env.environmentId) ||
          env.lists?.clientSessions.some((session) => session.connected && !session.current)),
    ),
  );
  const working = useAtomValue(environmentThreadShells.threadShellsAtom, (threads) =>
    threads.some((thread) => threadRuntimeIsActive(thread.runtime) || thread.remoteWorking),
  );
  const active = remote || working;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports transitions to the native AC power monitor
  useEffect(() => {
    void window.desktopBridge?.keepAwake?.setActivity(active);
  }, [active]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the blocker when this renderer leaves the workspace
  useEffect(
    () => () => {
      void window.desktopBridge?.keepAwake?.setActivity(false);
    },
    [],
  );
  return null;
}

function NotchIslandPublisher() {
  const threads = useQuietThreadShells();
  const projects = useProjects();
  const liveEnvironmentIds = useAtomValue(liveShellEnvironmentIdsAtom);
  const wakeClock = useSnoozeWakeClock(threads);
  const masked = useBroadcastModeEnabled();
  const mediaControls = useClientSettings((settings) => settings.notchMediaControls);
  const sony = useSonyIsland(masked, liveEnvironmentIds);
  const snapshot = masked
    ? null
    : {
        ...buildNotchIslandSnapshot(threads, projects, {
          now: new Date(wakeClock).toISOString(),
          liveEnvironmentIds,
        }),
        mediaControls,
        ...(sony ? { sony } : {}),
      };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the sidebar's visible work to the native island
  useEffect(() => {
    void window.desktopBridge?.notchIsland?.publishSnapshot(snapshot);
  }, [snapshot]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the native transcript when leaving the workspace
  useEffect(
    () => () => {
      void window.desktopBridge?.notchIsland?.publishSnapshot(null);
    },
    [],
  );
  return masked ? null : <NotchIslandChatBridge />;
}

export function DesktopActivity() {
  const { island, awake } = useDesktopTools();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the desktop profile after the preload is available
  useEffect(loadDesktopTools, []);
  return (
    <>
      {island?.enabled ? <NotchIslandPublisher /> : null}
      {awake ? <KeepAwakeActivity /> : null}
    </>
  );
}
