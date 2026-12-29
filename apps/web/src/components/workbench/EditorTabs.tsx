import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import {
  closeAllWorkbenchTabs,
  closeOtherWorkbenchTabs,
  closeUnmodifiedWorkbenchTabs,
  closeWorkbenchTab,
  closeWorkbenchTabsToSide,
  togglePinWorkbenchTab,
  type DiffMode,
  type WorkbenchTabState,
} from "@t3tools/client-runtime/state/pipelineReadingPath";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { useGT } from "gt-react";
import { Check, Ellipsis, Pin, Search, X } from "lucide-react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { type FileContextMenuAction, useFileContextMenu } from "~/fileContextMenu";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { FileIcon, iconClass } from "./common";

export interface WorkbenchTab {
  readonly path: string;
  readonly line: number | undefined;
  readonly column: number;
  readonly mode: DiffMode;
}

type TabContextMenuAction =
  | "close"
  | "close-others"
  | "close-all"
  | "close-unmodified"
  | "close-left"
  | "close-right"
  | "add-context"
  | "copy-path-menu"
  | "copy-relative"
  | "copy-name"
  | "copy-with-line"
  | "copy-absolute"
  | "toggle-pin"
  | "reveal-tree"
  | `file:${FileContextMenuAction}`;

function prefixFileMenuItems(
  items: readonly ContextMenuItem<FileContextMenuAction>[],
): ContextMenuItem<TabContextMenuAction>[] {
  return items.map(({ children, id, ...rest }) => ({
    ...rest,
    id: `file:${id}` as TabContextMenuAction,
    ...(children ? { children: prefixFileMenuItems(children) } : {}),
  }));
}

export function EditorTabs({
  environmentId,
  repoRoot,
  tabs,
  pinned,
  changedPaths,
  activePath,
  activeLine,
  onSelect,
  onTabsChange,
  onTogglePin,
  onRevealInTree,
  onSearch,
  onInsert,
}: {
  environmentId: EnvironmentId;
  repoRoot: string | undefined;
  tabs: readonly WorkbenchTab[];
  pinned: ReadonlySet<string>;
  changedPaths: ReadonlySet<string>;
  activePath: string;
  activeLine: number;
  onSelect: (tab: WorkbenchTab) => void;
  onTabsChange: (next: WorkbenchTabState<WorkbenchTab>) => void;
  onTogglePin: (next: {
    readonly tabs: readonly WorkbenchTab[];
    readonly pinned: ReadonlySet<string>;
  }) => void;
  onRevealInTree: (path: string) => void;
  onSearch: () => void;
  onInsert: ((text: string) => boolean) | undefined;
}) {
  const gt = useGT();
  const fileContextMenu = useFileContextMenu(environmentId);
  const currentActivePath = activePath || null;

  function close(file: string) {
    onTabsChange(closeWorkbenchTab(tabs, pinned, currentActivePath, file));
  }

  function togglePin(file: string) {
    onTogglePin(togglePinWorkbenchTab(tabs, pinned, file));
  }

  function copyText(text: string) {
    void writeTextToClipboard(text).then(undefined, () => {
      toastManager.add({
        type: "error",
        title: gt`Failed to copy path`,
      });
    });
  }

  async function handleContextMenu(
    event: ReactMouseEvent<HTMLElement>,
    tab: WorkbenchTab,
    tabIndex: number,
  ) {
    event.preventDefault();
    event.stopPropagation();
    const api = readLocalApi();
    if (!api) return;
    const isPinned = pinned.has(tab.path);
    const hasClosableOthers = tabs.some(
      (entry) => entry.path !== tab.path && !pinned.has(entry.path),
    );
    const hasClosableUnmodified = tabs.some(
      (entry) => !pinned.has(entry.path) && !changedPaths.has(entry.path),
    );
    const hasClosableLeft = tabs.slice(0, tabIndex).some((entry) => !pinned.has(entry.path));
    const hasClosableRight = tabs.slice(tabIndex + 1).some((entry) => !pinned.has(entry.path));
    const fileName = tab.path.split("/").at(-1) ?? tab.path;
    const line = tab.path === activePath ? activeLine : (tab.line ?? 1);
    const absolutePath = repoRoot
      ? formatFilePathForClipboard(resolveWorkspaceFilePath(tab.path, repoRoot))
      : null;
    const copyChildren: ContextMenuItem<TabContextMenuAction>[] = [
      { id: "copy-relative", label: gt`Relative Path`, detail: tab.path },
      { id: "copy-name", label: gt`File Name`, detail: fileName },
      { id: "copy-with-line", label: gt`Path with Line`, detail: `${tab.path}:${line}` },
      ...(absolutePath
        ? [{ id: "copy-absolute" as const, label: gt`Absolute Path`, detail: absolutePath }]
        : []),
    ];
    const items: ContextMenuItem<TabContextMenuAction>[] = [
      { id: "close", label: gt`Close` },
      { id: "close-others", label: gt`Close Other Tabs`, disabled: !hasClosableOthers },
      { id: "close-all", label: gt`Close All Tabs`, disabled: tabs.length === 0 },
      {
        id: "close-unmodified",
        label: gt`Close Unmodified Tabs`,
        disabled: !hasClosableUnmodified,
      },
      { id: "close-left", label: gt`Close Tabs to the Left`, disabled: !hasClosableLeft },
      { id: "close-right", label: gt`Close Tabs to the Right`, disabled: !hasClosableRight },
    ];
    if (onInsert) {
      items.push({
        id: "add-context",
        label: gt`Add to Agent Context`,
        icon: "message-square-plus",
        separatorBefore: true,
      });
    }
    items.push(
      {
        id: "copy-path-menu",
        label: gt`Copy Path/Reference`,
        icon: "copy",
        separatorBefore: !onInsert,
        children: copyChildren,
      },
      {
        id: "toggle-pin",
        label: isPinned ? gt`Unpin Tab` : gt`Pin Tab`,
        icon: isPinned ? "pin-off" : "pin",
        separatorBefore: true,
      },
      {
        id: "reveal-tree",
        label: gt`Select in File Tree`,
        icon: "folder-tree",
      },
    );
    const openInTarget = {
      environmentId,
      filePath: tab.path,
      workspaceRoot: repoRoot,
    };
    const fileItems = prefixFileMenuItems(fileContextMenu.buildItems(openInTarget));
    if (fileItems.length > 0) {
      fileItems[0] = { ...fileItems[0]!, separatorBefore: true };
      items.push(...fileItems);
    }
    const action = await api.contextMenu.show(
      items,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
    switch (action) {
      case "close":
        close(tab.path);
        break;
      case "close-others":
        onTabsChange(closeOtherWorkbenchTabs(tabs, pinned, tab.path));
        break;
      case "close-all":
        onTabsChange(closeAllWorkbenchTabs(tabs, pinned, currentActivePath));
        break;
      case "close-unmodified":
        onTabsChange(closeUnmodifiedWorkbenchTabs(tabs, pinned, changedPaths, currentActivePath));
        break;
      case "close-left":
        onTabsChange(closeWorkbenchTabsToSide(tabs, pinned, tab.path, "left", currentActivePath));
        break;
      case "close-right":
        onTabsChange(closeWorkbenchTabsToSide(tabs, pinned, tab.path, "right", currentActivePath));
        break;
      case "add-context":
        onInsert?.(serializeComposerFileLink(tab.path));
        break;
      case "copy-relative":
        copyText(tab.path);
        break;
      case "copy-name":
        copyText(fileName);
        break;
      case "copy-with-line":
        copyText(`${tab.path}:${line}`);
        break;
      case "copy-absolute":
        if (absolutePath) copyText(absolutePath);
        break;
      case "toggle-pin":
        togglePin(tab.path);
        break;
      case "reveal-tree":
        onRevealInTree(tab.path);
        break;
      case "copy-path-menu":
      case null:
        break;
      default:
        if (action.startsWith("file:")) {
          void fileContextMenu.activate(
            action.slice("file:".length) as FileContextMenuAction,
            openInTarget,
          );
        }
        break;
    }
  }

  return (
    <>
      <div
        role="tablist"
        className="flex h-full min-w-0 flex-1 overflow-x-auto"
        onWheel={(event) => {
          const el = event.currentTarget;
          if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && el.scrollWidth > el.clientWidth) {
            el.scrollLeft += event.deltaY;
          }
        }}
      >
        {tabs.map((tab, tabIndex) => {
          const isPinned = pinned.has(tab.path);
          return (
            <div
              key={tab.path}
              data-editor-tab={tab.path}
              data-pinned={isPinned ? "true" : undefined}
              onContextMenu={(event) => void handleContextMenu(event, tab, tabIndex)}
              onMouseDown={(event) => {
                if (event.button === 1) event.preventDefault();
              }}
              onAuxClick={(event) => {
                if (event.button !== 1) return;
                event.preventDefault();
                event.stopPropagation();
                close(tab.path);
              }}
              className={cn(
                "flex h-full max-w-48 shrink-0 items-center gap-1 border-b-2 border-transparent px-1.5 text-xs text-muted-foreground",
                activePath === tab.path && "border-primary bg-background text-foreground",
                tabs.length === 1 && "min-w-0 shrink",
              )}
            >
              <SharedTooltipTrigger
                label={tab.path}
                render={
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activePath === tab.path}
                    ref={(el) => {
                      if (el && tab.path === activePath)
                        el.scrollIntoView({ block: "nearest", inline: "nearest" });
                    }}
                    onClick={() => onSelect(tab)}
                    className="flex h-full min-w-0 items-center gap-1.5"
                  >
                    <FileIcon path={tab.path} />
                    <span className="truncate" dir="auto">
                      {tab.path.split("/").at(-1)}
                    </span>
                  </button>
                }
              />
              {isPinned ? (
                <SharedTooltipTrigger
                  label={gt`Unpin Tab`}
                  render={
                    <button
                      type="button"
                      className="rounded p-0.5 text-primary/80 hover:bg-muted hover:text-foreground"
                      aria-label={gt`Unpin Tab`}
                      onClick={() => togglePin(tab.path)}
                    >
                      <Pin className="size-3" />
                    </button>
                  }
                />
              ) : (
                <button
                  type="button"
                  className="rounded p-0.5 hover:bg-muted"
                  aria-label={gt`Close file`}
                  onClick={() => close(tab.path)}
                >
                  <X className="size-3" />
                </button>
              )}
            </div>
          );
        })}
      </div>
      <Menu>
        <MenuTrigger
          aria-label={gt`Open files`}
          render={<button type="button" className={iconClass} />}
        >
          <Ellipsis className="size-4" />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={onSearch}>
            <Search />
            {gt`Find file or symbol`} ⌘P
          </MenuItem>
          {tabs.map((tab) => (
            <MenuItem key={tab.path} onClick={() => onSelect(tab)}>
              <FileIcon path={tab.path} />
              <span className="min-w-0 flex-1 truncate" dir="ltr">
                {tab.path}
              </span>
              {pinned.has(tab.path) && <Pin className="size-3 shrink-0 text-muted-foreground" />}
              {tab.path === activePath && <Check className="size-3.5 shrink-0" />}
            </MenuItem>
          ))}
          {tabs.length > 1 && (
            <>
              <MenuSeparator />
              <MenuItem
                onClick={() => onTabsChange(closeAllWorkbenchTabs(tabs, pinned, currentActivePath))}
              >
                {gt`Close All Tabs`}
              </MenuItem>
            </>
          )}
        </MenuPopup>
      </Menu>
    </>
  );
}
