import { MISSION_MINI_MENU_ACTION, MISSION_MINI_WINDOW_NAME } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";

import { isElectron } from "~/env";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { useNativeTitlebarHeight } from "../../lib/windowControlsOverlay";
import { useDelegatedUnderParent, useProjects, useQuietThreadShells } from "../../state/entities";
import {
  createPopoutContainer,
  makeNodesWithThisDocument,
  mirrorDocumentStyles,
  stylesLoaded,
} from "../../threadPopoutStore";
import { PortalContainerContext } from "../ui/portal-container";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { useUiStateStore } from "../../uiStateStore";
import { useNowMinute } from "../../hooks/useNowMinute";
import { buildThreadRouteParams } from "../../threadRoutes";
import { collectMissionThreads, MISSION_GROUPS } from "./mission.logic";
import { MissionMiniStrip } from "./MissionMiniStrip";

interface MiniWindow {
  readonly name: string;
  readonly window: Window;
  readonly container: HTMLElement;
  readonly popups: HTMLElement;
  readonly stopMirroringStyles: () => void;
}

const useMiniStore = create<{ readonly mini: MiniWindow | null }>(() => ({ mini: null }));

// The desktop app matches the window by name prefix and a closing window keeps its name briefly.
let openedMinis = 0;
let opening = false;

export const missionMiniSupported = isElectron;

function closeMissionMini() {
  const mini = useMiniStore.getState().mini;
  if (mini === null) return;
  useMiniStore.setState({ mini: null });
  mini.stopMirroringStyles();
  mini.window.close();
}

/** Opens the always-on-top agents window, or raises the one that is open. */
export async function openMissionMini(): Promise<void> {
  const bridge = window.desktopBridge;
  if (bridge === undefined || opening) return;
  const existing = useMiniStore.getState().mini;
  if (existing !== null && !existing.window.closed) {
    await bridge.revealThreadPopout(existing.name);
    return;
  }
  opening = true;
  try {
    openedMinis += 1;
    const name = `${MISSION_MINI_WINDOW_NAME}:${openedMinis}`;
    await bridge.allowThreadPopout(name);
    const child = window.open("about:blank", name, "popup");
    if (child === null) return;
    makeNodesWithThisDocument(child.document);
    const stopMirroringStyles = mirrorDocumentStyles(child.document);
    await stylesLoaded(child.document);
    const container = createPopoutContainer(child.document);
    const popups = createPopoutContainer(child.document);
    child.addEventListener("pagehide", closeMissionMini);
    useMiniStore.setState({
      mini: { name, window: child, container, popups, stopMirroringStyles },
    });
  } finally {
    opening = false;
  }
}

function MiniAgents() {
  const gt = useGT();
  const navigate = useNavigate();
  const nowMinute = useNowMinute();
  const threads = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById);
  const projects = useProjects();
  const titlebarHeight = useNativeTitlebarHeight();
  const entries = collectMissionThreads(
    threads,
    delegatedUnderParent,
    localLastVisitedAt,
    `${nowMinute}:00.000Z`,
  ).toSorted((a, b) => MISSION_GROUPS.indexOf(a.group) - MISSION_GROUPS.indexOf(b.group));
  return (
    <div
      className="flex h-dvh min-h-0 flex-col bg-background text-foreground"
      style={{ paddingTop: titlebarHeight }}
    >
      <title>{gt`Agents`}</title>
      {entries.length === 0 ? (
        <p className="m-auto px-2 text-center text-xs text-muted-foreground">
          <T>No agents running</T>
        </p>
      ) : (
        <MissionMiniStrip
          entries={entries}
          projectTitle={(thread) =>
            projects.find(
              (project) =>
                project.environmentId === thread.environmentId && project.id === thread.projectId,
            )?.title ?? ""
          }
          onOpen={(thread) => {
            void window.desktopBridge?.revealWindow();
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams({
                environmentId: thread.environmentId,
                threadId: thread.id,
              }),
            });
          }}
        />
      )}
    </div>
  );
}

/** Draws the agents list into the mini window and opens it when the tray asks. */
export function MissionMiniHost() {
  const mini = useMiniStore((state) => state.mini);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the tray's menu action reaches the page only through the desktop bridge, and the window closes with this host
  useEffect(() => {
    const unsubscribe = window.desktopBridge?.onMenuAction((action) => {
      if (action === MISSION_MINI_MENU_ACTION) void openMissionMini();
    });
    return () => {
      unsubscribe?.();
      closeMissionMini();
    };
  }, []);
  if (mini === null) return null;
  return createPortal(
    <OwnerWindowContext value={mini.window}>
      <PortalContainerContext value={mini.popups}>
        <SharedTooltipProvider>
          <MiniAgents />
        </SharedTooltipProvider>
      </PortalContainerContext>
    </OwnerWindowContext>,
    mini.container,
  );
}
