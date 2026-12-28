import {
  DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
  DesktopAppActivationPlatform,
} from "@t3tools/contracts/desktopAppActivation";
import { openAsThreadBlocker } from "@t3tools/client-runtime/side-thread";
import * as Schema from "effect/Schema";
import { FolderPlusIcon, type LucideIcon, MessageSquareShareIcon } from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { useState, type DragEvent, type ReactNode } from "react";

import { useOpenLocalWorkspace } from "../../hooks/useOpenLocalWorkspace";
import { randomUUID } from "../../lib/utils";
import { SIDE_CHAT_DROP_ATTRIBUTE, useSideChatDragStore } from "../../sideChatDragStore";
import { useThreadShell } from "../../state/entities";
import { resolveLocalFilePath } from "../chat/folderDrop";
import { splitTransferredFiles } from "../chat/workspaceFileDrop";
import { setFileDragActive } from "../Sidebar.logic";
import { toastManager } from "../ui/toast";
import { stackedThreadToast } from "../ui/toastHelpers";

const isActivationPlatform = Schema.is(DesktopAppActivationPlatform);

// React bubbles events from portals (an open menu, a dialog) through this zone
// even though they sit outside it on screen, so only count drags over the sidebar.
function isFileDrag(event: DragEvent) {
  return (
    event.dataTransfer.types.includes("Files") && event.currentTarget.contains(event.target as Node)
  );
}

/**
 * Folders dropped from the OS file manager open as projects, like `t3 <dir>`.
 * Thread rows take file drops for themselves by calling preventDefault first;
 * this zone then stays hidden and only picks up folders from the drop.
 * Browsers expose no absolute paths, so only the desktop app can add them.
 */
export function SidebarFolderDrop(props: { children: ReactNode }) {
  const gt = useGT();
  const [isActive, setIsActive] = useState(false);
  const openLocalWorkspace = useOpenLocalWorkspace();
  const bridge = window.desktopBridge;
  const setActive = (active: boolean) => setFileDragActive(setIsActive, active);

  const addFolders = async (folders: File[]) => {
    if (bridge === undefined) {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Dropping folders needs the desktop app`,
          description: gt`Browsers do not share folder paths. Use Add project to choose a folder.`,
        }),
      );
      return;
    }
    const platform = bridge.getClientPlatform();
    if (!openLocalWorkspace.ready || !isActivationPlatform(platform)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`This computer's server is not connected yet`,
          description: gt`Try again when it connects.`,
        }),
      );
      return;
    }
    // One at a time, so the last folder is the one left open.
    for (const folder of folders) {
      const workspaceRoot = resolveLocalFilePath(folder, bridge.getPathForFile);
      const response =
        workspaceRoot === null
          ? null
          : await openLocalWorkspace.open({
              version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
              requestId: randomUUID(),
              type: "open-workspace",
              workspaceRoot,
              platform,
            });
      if (response?.ok) continue;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not add "${{ name: folder.name }}"`,
          description: response?.message ?? gt`T3 Code could not read the folder's path.`,
        }),
      );
    }
  };

  const onDragOver = (event: DragEvent) => {
    if (!isFileDrag(event)) return;
    if (event.defaultPrevented) {
      setActive(false);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setActive(true);
  };

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      {...{ [SIDE_CHAT_DROP_ATTRIBUTE]: "" }}
      onDragEnter={onDragOver}
      onDragOver={onDragOver}
      onDragLeave={(event) => {
        if (!isFileDrag(event)) return;
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setActive(false);
      }}
      onDrop={(event) => {
        if (!isFileDrag(event)) return;
        const claimedByRow = event.defaultPrevented;
        event.preventDefault();
        setActive(false);
        const { files, folders } = splitTransferredFiles(event.dataTransfer);
        if (folders.length > 0) void addFolders(folders);
        if (files.length > 0 && !claimedByRow) {
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: gt`Only folders can be added as projects`,
              description: gt`Drop files on a thread to attach them.`,
            }),
          );
        }
      }}
    >
      {props.children}
      {isActive ? (
        <SidebarDropOverlay icon={FolderPlusIcon}>
          {bridge === undefined
            ? gt`Dropping folders needs the desktop app`
            : gt`Drop folders to add projects`}
        </SidebarDropOverlay>
      ) : null}
      <SideChatDropOverlay />
    </div>
  );
}

function SidebarDropOverlay(props: { icon: LucideIcon; children: ReactNode }) {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-1.5 z-30 flex flex-col items-center justify-center gap-2 rounded-lg px-4 text-center bg-sidebar/90 text-sm text-sidebar-foreground ring-1 ring-inset ring-primary/70"
    >
      <props.icon className="size-5 text-sidebar-muted-foreground" />
      {props.children}
    </div>
  );
}

/** Shown while a side chat's tab is held over the sidebar; the tab strip handles the drop. */
function SideChatDropOverlay() {
  const m = useMessages();
  const over = useSideChatDragStore((state) => state.over);
  const sideChat = useThreadShell(over);
  if (over === null) return null;
  return (
    <SidebarDropOverlay icon={MessageSquareShareIcon}>
      {m(openAsThreadBlocker(sideChat) ?? msg("Drop to open as a thread"))}
    </SidebarDropOverlay>
  );
}
