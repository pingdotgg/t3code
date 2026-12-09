import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import { create } from "zustand";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { readLocalApi } from "../../localApi";
import { type SidebarThreadGroup, useKanbanStore } from "../kanban/kanbanStore";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

export type SidebarGroupMenuId = `group:${string}`;

export const isSidebarGroupMenuId = (id: string): id is SidebarGroupMenuId =>
  id.startsWith("group:");

/** The tree row id of a group header; its thread rows name it as their parent. */
export const sidebarGroupRowId = (groupId: string) => `group:${groupId}`;

/** Marks a group header as a place a dragged thread can be dropped into. */
export const SIDEBAR_GROUP_DROP_ATTRIBUTE = "data-sidebar-group-drop";

/** The group under a point, for a thread dragged and let go there. */
export function sidebarGroupAt(x: number, y: number): string | null {
  for (const element of document.elementsFromPoint(x, y)) {
    const header = element.closest(`[${SIDEBAR_GROUP_DROP_ATTRIBUTE}]`);
    if (header !== null) return header.getAttribute(SIDEBAR_GROUP_DROP_ATTRIBUTE);
  }
  return null;
}

const useGroupNameRequest = create<{
  readonly request: {
    readonly title: string;
    readonly initial: string;
    readonly submit: (name: string) => void;
  } | null;
}>(() => ({ request: null }));

function askGroupName(title: string, initial: string, submit: (name: string) => void) {
  useGroupNameRequest.setState({ request: { title, initial, submit } });
}

/** "Move to group", for the thread menu and the menu of a selection. */
export function useSidebarGroupMenu() {
  const gt = useGT();
  const groups = useKanbanStore((state) => state.sidebarGroups);
  const menuItem = (threadKeys: ReadonlyArray<string>): ContextMenuItem<SidebarGroupMenuId> => {
    const grouped = groups.some((group) =>
      group.threadKeys.some((key) => threadKeys.includes(key)),
    );
    const only = threadKeys.length === 1 ? threadKeys[0] : undefined;
    return {
      id: "group:menu",
      label: gt`Move to group`,
      children: [
        ...groups.map((group) => ({
          id: `group:move:${group.id}` as const,
          label: group.name,
          checked: only !== undefined && group.threadKeys.includes(only),
        })),
        { id: "group:new", label: gt`New group…`, separatorBefore: groups.length > 0 },
        ...(grouped ? [{ id: "group:remove" as const, label: gt`Remove from group` }] : []),
      ],
    };
  };
  const choose = (id: SidebarGroupMenuId, threadKeys: ReadonlyArray<string>) => {
    const store = useKanbanStore.getState();
    if (id === "group:new") {
      askGroupName(gt`New group`, "", (name) => store.createSidebarGroup(name, threadKeys));
      return;
    }
    if (id === "group:remove") {
      store.moveToSidebarGroup(null, threadKeys);
      return;
    }
    if (id.startsWith("group:move:")) {
      store.moveToSidebarGroup(id.slice("group:move:".length), threadKeys);
    }
  };
  return { menuItem, choose };
}

/** A group's header in the sidebar: it folds its threads away and takes dropped threads. */
export function SidebarThreadGroupHeader(props: {
  readonly group: SidebarThreadGroup;
  readonly count: number;
}) {
  const gt = useGT();
  const { group } = props;
  const toggle = useKanbanStore((state) => state.toggleSidebarGroup);
  const openMenu = async (position: { x: number; y: number }, source: ContextMenuSource) => {
    const api = readLocalApi();
    if (!api) return;
    const clicked = await settlePromise(() =>
      api.contextMenu.show(
        [
          { id: "rename", label: gt`Rename group…` },
          { id: "delete", label: gt`Delete group`, destructive: true },
        ],
        position,
        source,
      ),
    );
    if (clicked._tag === "Failure" || clicked.value === null) return;
    const store = useKanbanStore.getState();
    if (clicked.value === "rename") {
      askGroupName(gt`Rename group`, group.name, (name) =>
        store.renameSidebarGroup(group.id, name),
      );
    } else {
      store.deleteSidebarGroup(group.id);
    }
  };
  return (
    <li className="relative mt-2 list-none first:mt-0">
      <button
        type="button"
        data-sidebar-row={sidebarGroupRowId(group.id)}
        {...{ [SIDEBAR_GROUP_DROP_ATTRIBUTE]: group.id }}
        aria-expanded={!group.collapsed}
        onClick={() => toggle(group.id)}
        onContextMenu={(event) => {
          event.preventDefault();
          void openMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
        }}
        className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90">
          {group.name}
        </span>
        <span className="text-xs tabular-nums text-sidebar-muted-foreground">{props.count}</span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            group.collapsed && "-rotate-90",
          )}
        />
      </button>
    </li>
  );
}

/** Names a new group or renames one. Mounted once, with the sidebar. */
export function SidebarGroupNameDialog() {
  const request = useGroupNameRequest((state) => state.request);
  if (request === null) return null;
  return <GroupNameForm key={request.title + request.initial} request={request} />;
}

function GroupNameForm(props: {
  readonly request: NonNullable<ReturnType<typeof useGroupNameRequest.getState>["request"]>;
}) {
  const gt = useGT();
  const [name, setName] = useState(props.request.initial);
  const close = () => useGroupNameRequest.setState({ request: null });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="sm:max-w-sm">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim().length === 0) return;
            props.request.submit(name);
            close();
          }}
        >
          <DialogHeader>
            <DialogTitle>{props.request.title}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Input
              autoFocus
              value={name}
              placeholder={gt`Reviews`}
              aria-label={gt`Group name`}
              onChange={(event) => setName(event.target.value)}
            />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={name.trim().length === 0}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
