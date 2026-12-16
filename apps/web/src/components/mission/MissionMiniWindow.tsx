import { MISSION_MINI_MENU_ACTION, MISSION_MINI_WINDOW_NAME } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";

import { isElectron } from "~/env";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { useDelegatedUnderParent, useProjects, useQuietThreadShells } from "../../state/entities";
import {
  makeNodesWithThisDocument,
  mirrorDocumentStyles,
  stylesLoaded,
} from "../../threadPopoutStore";
import { useUiStateStore } from "../../uiStateStore";
import { useNowMinute } from "../../hooks/useNowMinute";
import { buildThreadRouteParams } from "../../threadRoutes";
import { collectMissionThreads, MISSION_GROUPS, type MissionGroup } from "./mission.logic";

interface MiniWindow {
  readonly name: string;
  readonly window: Window;
  readonly container: HTMLElement;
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
    const container = document.createElement("div");
    child.document.body.appendChild(container);
    child.addEventListener("pagehide", closeMissionMini);
    useMiniStore.setState({ mini: { name, window: child, container, stopMirroringStyles } });
  } finally {
    opening = false;
  }
}

const GROUP_DOT: Record<MissionGroup, string> = {
  needs: "bg-warning",
  working: "bg-info",
  failed: "bg-destructive",
  done: "bg-success",
};

function MiniAgents() {
  const gt = useGT();
  const navigate = useNavigate();
  const nowMinute = useNowMinute();
  const threads = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById);
  const projects = useProjects();
  const entries = collectMissionThreads(
    threads,
    delegatedUnderParent,
    localLastVisitedAt,
    `${nowMinute}:00.000Z`,
  ).toSorted((a, b) => MISSION_GROUPS.indexOf(a.group) - MISSION_GROUPS.indexOf(b.group));
  const labels: Record<MissionGroup, string> = {
    needs: gt`Needs you`,
    working: gt({ context: "mission control group" })`Working`,
    done: gt({ context: "mission control group" })`Done`,
    failed: gt({ context: "mission control group" })`Failed`,
  };
  return (
    <div className="flex h-dvh min-h-0 flex-col bg-background text-foreground">
      <title>{gt`Agents`}</title>
      {entries.length === 0 ? (
        <p className="m-auto px-4 text-center text-sm text-muted-foreground">
          <T>No agents running</T>
        </p>
      ) : (
        <ul className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {entries.map(({ thread, group }) => (
            <li key={`${thread.environmentId}:${thread.id}`}>
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => {
                  void window.desktopBridge?.revealWindow();
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams({
                      environmentId: thread.environmentId,
                      threadId: thread.id,
                    }),
                  });
                }}
              >
                <span
                  role="img"
                  aria-label={labels[group]}
                  className={`size-2 shrink-0 rounded-full ${GROUP_DOT[group]}`}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{thread.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {projects.find(
                      (project) =>
                        project.environmentId === thread.environmentId &&
                        project.id === thread.projectId,
                    )?.title ?? ""}{" "}
                    · {labels[group]}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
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
      <MiniAgents />
    </OwnerWindowContext>,
    mini.container,
  );
}
