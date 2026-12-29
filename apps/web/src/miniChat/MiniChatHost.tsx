// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import { useEffect, useRef } from "react";
import { toastManager } from "../components/ui/toast";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useScratchProject } from "../hooks/useScratchProject";
import { useStableCallback } from "../hooks/useStableCallback";
import { closeThreadPopout, openThreadPopout, useThreadPopoutStore } from "../threadPopoutStore";

const loadPopoutChat = () => import("../components/threadPopoutChat");

export function MiniChatHost() {
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  const scratch = useScratchProject();
  const gt = useGT();
  const opening = useRef(false);
  const toggle = useStableCallback(async () => {
    const existing = useThreadPopoutStore
      .getState()
      .popouts.find((popout) => popout.quickDraftId !== undefined);
    if (existing) {
      closeThreadPopout(existing.threadRef);
      return;
    }
    const current = activeThread ?? activeDraftThread;
    let project = current
      ? scopeProjectRef(current.environmentId, current.projectId)
      : defaultProjectRef;
    if (!project) {
      const environmentId = scratch.scratchEnvironmentId(null);
      const fallback = environmentId ? await scratch.openScratchProject(environmentId) : null;
      if (fallback) project = scopeProjectRef(fallback.environmentId, fallback.id);
    }
    if (!project) {
      void window.desktopBridge?.revealWindow();
      toastManager.add({
        type: "info",
        title: gt`Connect a machine or open a project to use Quick Chat.`,
      });
      return;
    }
    const draft = await handleNewThread(project, { quickChat: true });
    if (draft) {
      const opened = await openThreadPopout(
        scopeThreadRef(project.environmentId, draft.threadId),
        loadPopoutChat,
        draft.draftId,
      );
      if (!opened) throw new Error("Quick Chat window unavailable");
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to Electron's system-wide shortcut until the app shell unmounts
  useEffect(
    () =>
      window.desktopBridge?.quickChat?.onToggle(() => {
        if (opening.current) return;
        opening.current = true;
        void toggle()
          .catch(() => {
            void window.desktopBridge?.revealWindow();
            toastManager.add({ type: "error", title: gt`Could not open Quick Chat` });
          })
          .finally(() => {
            opening.current = false;
          });
      }),
    [toggle, gt],
  );
  return null;
}
