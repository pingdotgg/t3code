import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  groupDifferences,
  threadGroups,
  type GroupDifferences,
} from "@t3tools/client-runtime/state/thread-groups";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useState } from "react";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "../Sidebar.snooze";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import type { ThreadGroup } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  AlarmClockOffIcon,
  ClockIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  EllipsisIcon,
  ListTreeIcon,
  PencilIcon,
  Undo2Icon,
  UngroupIcon,
} from "lucide-react";
import { cn } from "~/lib/utils";
import { resolveSidebarFolderDot, type SidebarSection } from "../Sidebar.logic";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
  MenuSub,
  MenuSubTrigger,
  MenuSubPopup,
  MenuItemDetail,
} from "../ui/menu";

type Thread = EnvironmentThreadShell;
interface Outline {
  readonly id: string;
  readonly group: ThreadGroup;
  readonly members: readonly Thread[];
  readonly section: SidebarSection;
  readonly differences: GroupDifferences;
  readonly active: boolean;
  readonly collapsed: boolean;
  readonly sharedWakeAt: string | null;
}

// One outline for each group in each section. `collapsed` holds group ids.
export function sidebarOutlines(
  sections: ReadonlyArray<readonly [SidebarSection, readonly Thread[]]>,
  collapsed: ReadonlySet<string>,
  activeKey: string | null,
  projects: ReadonlyMap<string, string>,
) {
  const result = new Map<string, Outline>();
  const projectKey = (t: Thread) => {
    const key = `${t.environmentId}:${t.projectId}`;
    return projects.get(key) ?? key;
  };
  for (const [section, threads] of sections) {
    for (const [groupId, members] of threadGroups(threads)) {
      const keys = members.map((t) => scopedThreadKey(scopeThreadRef(t.environmentId, t.id)));
      const id = `group:${section}:${groupId}`;
      const outline = {
        id,
        group: members[0]!.group!,
        section,
        members,
        active: activeKey !== null && keys.includes(activeKey),
        collapsed: collapsed.has(groupId),
        differences: groupDifferences(members, projectKey),
        sharedWakeAt:
          section === "snoozed" && members.every((t) => t.snoozedUntil === members[0]!.snoozedUntil)
            ? (members[0]!.snoozedUntil ?? null)
            : null,
      };
      for (const key of keys) result.set(key, outline);
    }
  }
  return result;
}

export function SidebarThreadGroup(props: {
  outline: Outline;
  canEdit: boolean;
  canSettle: boolean;
  onToggle: () => void;
  onSettle: () => void;
  timestampFormat: TimestampFormat;
  snoozeNow: string;
  onSnooze: (choice: Pick<SnoozePreset, "snoozedUntil">) => void;
  onWake: () => void;
  onEdit: (action: "rename" | "dissolve") => void;
}) {
  const gt = useGT();
  const { group, active, collapsed, members, id, section } = props.outline;
  const settled = section === "settled";
  const snoozed = section === "snoozed";
  const m = useMessages();
  const [presets, setPresets] = useState<readonly SnoozePreset[]>([]);
  const { environmentId } = members[0]!;
  const sharedWake = props.outline.sharedWakeAt
    ? snoozeWakeLabel(props.outline.sharedWakeAt, { now: props.snoozeNow }, m)
    : null;
  const dot = collapsed ? resolveSidebarFolderDot(members) : null;
  return (
    <li className="mt-1 flex h-8 shrink-0 list-none items-center gap-1 first:mt-0">
      <button
        type="button"
        data-sidebar-row={id}
        data-sidebar-parent={
          section === "active" || section === "pinned" ? undefined : `shelf:${section}`
        }
        aria-expanded={!collapsed}
        onClick={props.onToggle}
        className={cn(
          "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left text-sm font-medium outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          active ? "text-thread-group" : "text-sidebar-foreground",
        )}
      >
        <ChevronDownIcon
          className={cn("size-3 shrink-0 text-icon-muted", collapsed && "-rotate-90")}
        />
        <ListTreeIcon className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{group.name}</span>
        {dot ? (
          <span
            className={cn(
              "size-1.5 rounded-full",
              dot === "attention"
                ? "bg-warning"
                : dot === "failed"
                  ? "bg-error"
                  : dot === "unread"
                    ? "bg-success"
                    : "bg-info",
            )}
          />
        ) : null}
        {sharedWake ? (
          <span className="flex shrink-0 items-center gap-1 text-xs font-normal text-info-foreground">
            <ClockIcon className="size-3" />
            {sharedWake}
          </span>
        ) : null}
        <span className="text-xs font-normal text-secondary-label tabular-nums">
          {members.length}
        </span>
      </button>
      <Menu
        onOpenChange={(open) => {
          if (open && !snoozed)
            setPresets(resolveSnoozePresets(new Date(), props.timestampFormat, environmentId, m));
        }}
      >
        <MenuTrigger
          render={
            <Button
              data-sidebar-action-for={id}
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Group actions for ${{ name: group.name }}`}
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem disabled={!props.canSettle} onClick={props.onSettle}>
            {settled ? <Undo2Icon /> : <CircleCheckIcon />}
            {settled ? <T>Reopen group</T> : <T>Settle group</T>}
          </MenuItem>
          {snoozed ? (
            <MenuItem disabled={!props.canSettle} onClick={props.onWake}>
              <AlarmClockOffIcon />
              <T>Wake group</T>
            </MenuItem>
          ) : (
            <MenuSub>
              <MenuSubTrigger
                disabled={
                  !props.canSettle || !members.every((t) => canSnooze(t, { now: props.snoozeNow }))
                }
              >
                <ClockIcon />
                <T>Snooze group</T>
              </MenuSubTrigger>
              <MenuSubPopup>
                {presets.map((preset) => (
                  <MenuItem
                    key={preset.id}
                    onClick={() => {
                      const choice = pickSnoozePreset(
                        presets,
                        preset.id,
                        props.timestampFormat,
                        environmentId,
                        m,
                      );
                      if (choice) props.onSnooze(choice);
                    }}
                  >
                    {preset.label}
                    <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
                  </MenuItem>
                ))}
                {presets.length ? <MenuSeparator /> : null}
                <MenuItem
                  onClick={async () => {
                    const choice = await requestCustomSnooze();
                    if (choice) props.onSnooze(choice);
                  }}
                >
                  <T>Custom…</T>
                </MenuItem>
              </MenuSubPopup>
            </MenuSub>
          )}
          <MenuSeparator />
          <MenuItem disabled={!props.canEdit} onClick={() => props.onEdit("rename")}>
            <PencilIcon />
            <T>Rename group</T>
          </MenuItem>
          <MenuItem disabled={!props.canEdit} onClick={() => props.onEdit("dissolve")}>
            <UngroupIcon />
            <T>Ungroup threads</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </li>
  );
}
