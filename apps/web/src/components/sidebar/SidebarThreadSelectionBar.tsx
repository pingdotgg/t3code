import { useAtomValue } from "@effect/atom-react";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadGroup,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  AlarmClockOffIcon,
  ArchiveIcon,
  CheckIcon,
  ClockIcon,
  ListTreeIcon,
  MailOpenIcon,
  MoreHorizontalIcon,
  PinIcon,
  PinOffIcon,
  RefreshCwIcon,
  Trash2Icon,
  Undo2Icon,
  UngroupIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { environmentIdsKey } from "../../state/environmentAtomList";
import { environmentSessionStatesAtom, sessionHasScope } from "../../state/session";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { resolveWebBulkThreadPlan } from "../Sidebar.logic";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "../Sidebar.snooze";
import { joinableGroups } from "../ThreadGroupDialog";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const EMPTY_PRESETS: ReadonlyArray<SnoozePreset> = [];

export function SidebarThreadSelectionBar(props: {
  readonly orderedThreadKeys: readonly string[];
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly timestampFormat: TimestampFormat;
  readonly snoozeNow: string;
  readonly busy: boolean;
  readonly confirmThreadDelete: boolean;
  readonly onCancel: () => void;
  readonly onToggleSelectAll: () => void;
  readonly onSettle: (threads: readonly EnvironmentThreadShell[]) => void;
  readonly onUnsettle: (threads: readonly EnvironmentThreadShell[]) => void;
  readonly onSnooze: (
    threads: readonly EnvironmentThreadShell[],
    preset: Pick<SnoozePreset, "snoozedUntil">,
  ) => void;
  readonly onSnoozeCustom: (threads: readonly EnvironmentThreadShell[]) => void;
  readonly onUnsnooze: (threads: readonly EnvironmentThreadShell[]) => void;
  readonly onPin: (threads: readonly EnvironmentThreadShell[]) => void;
  readonly onUnpin: (threads: readonly EnvironmentThreadShell[]) => void;
  readonly onMarkUnread: (threads: readonly EnvironmentThreadShell[]) => void;
  readonly onRegenerateTitles: (threads: readonly EnvironmentThreadShell[]) => void;
  readonly onJoinGroup: (threads: readonly EnvironmentThreadShell[], group: ThreadGroup) => void;
  readonly onOpenGroupDialog: (threads: readonly EnvironmentThreadShell[]) => void;
  readonly onUngroup: (threads: readonly EnvironmentThreadShell[]) => void;
  readonly onArchive: (threads: readonly EnvironmentThreadShell[]) => void;
  readonly onDelete: (threads: readonly EnvironmentThreadShell[]) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const selectionMode = useThreadSelectionStore((state) => state.selectionMode);
  const selectedThreadKeys = useThreadSelectionStore((state) => state.selectedThreadKeys);
  const [snoozePresets, setSnoozePresets] = useState<ReadonlyArray<SnoozePreset>>(EMPTY_PRESETS);

  const visibleSelectedThreads = props.orderedThreadKeys.flatMap((key) => {
    if (!selectedThreadKeys.has(key)) return [];
    const thread = props.threadByKey.get(key);
    return thread ? [thread] : [];
  });

  const environmentIds = [...new Set(visibleSelectedThreads.map((thread) => thread.environmentId))];
  const sessions = useAtomValue(environmentSessionStatesAtom(environmentIdsKey(environmentIds)));

  if (!selectionMode && visibleSelectedThreads.length === 0) {
    return null;
  }

  const sessionByEnvironment = new Map(environmentIds.map((id, index) => [id, sessions[index]!]));
  const serverConfigEnvironmentIds = new Set(props.serverConfigs.keys());
  const plan = resolveWebBulkThreadPlan({
    threads: visibleSelectedThreads,
    now: props.snoozeNow,
    serverConfigEnvironmentIds,
    canOperateEnvironment: (environmentId) =>
      sessionHasScope(sessionByEnvironment.get(environmentId)!, AuthOrchestrationOperateScope),
    isTriageAllowed: (environmentId) =>
      !sessionDeniesScope(sessionByEnvironment.get(environmentId)!, AuthOrchestrationOperateScope),
  });

  const selectedCount = visibleSelectedThreads.length;
  const allVisibleSelected =
    props.orderedThreadKeys.length > 0 &&
    props.orderedThreadKeys.every((key) => selectedThreadKeys.has(key));
  const { busy } = props;

  const isSubset = (targetCount: number) =>
    selectedCount > 0 && targetCount > 0 && targetCount < selectedCount;

  const countLabel =
    selectedCount === 0
      ? gt`Select threads`
      : gt`${plural(
          { count: selectedCount },
          {
            one: part`${{ count: selectedCount }} selected`,
            other: part`${{ count: selectedCount }} selected`,
          },
        )}`;

  const selectAllLabel = gt`Select all`;
  const deselectAllLabel = gt`Deselect all`;
  const primaryIsUnsettle = plan.settle.length === 0 && plan.unsettle.length > 0;
  const settleLabel = isSubset(plan.settle.length)
    ? gt`Settle (${{ count: plan.settle.length }})`
    : gt({ context: "verb, settle the thread" })`Settle`;
  const unsettleLabel = isSubset(plan.unsettle.length)
    ? gt`Un-settle (${{ count: plan.unsettle.length }})`
    : gt({ context: "verb, un-settle the thread" })`Un-settle`;
  const archiveLabel = isSubset(plan.archive.length)
    ? gt`Archive (${{ count: plan.archive.length }})`
    : gt({ context: "verb, archive the thread" })`Archive`;
  const snoozeLabel = isSubset(plan.snooze.length)
    ? gt`Snooze (${{ count: plan.snooze.length }})`
    : gt({ context: "verb, snooze the thread" })`Snooze`;
  const wakeLabel = isSubset(plan.unsnooze.length)
    ? gt`Wake (${{ count: plan.unsnooze.length }})`
    : gt({ context: "verb, wake a snoozed thread" })`Wake`;
  const pinLabel = isSubset(plan.pin.length)
    ? gt`Pin (${{ count: plan.pin.length }})`
    : gt({ context: "verb, pin the thread" })`Pin`;
  const unpinLabel = isSubset(plan.unpin.length)
    ? gt`Unpin (${{ count: plan.unpin.length }})`
    : gt({ context: "verb, unpin the thread" })`Unpin`;
  const markUnreadLabel = isSubset(plan.markUnread.length)
    ? gt`Mark unread (${{ count: plan.markUnread.length }})`
    : gt`Mark unread`;
  const regenerateTitleLabel = isSubset(plan.regenerateTitle.length)
    ? gt`Regenerate titles (${{ count: plan.regenerateTitle.length }})`
    : gt`Regenerate titles`;
  const deleteLabel =
    plan.delete.length > 0
      ? props.confirmThreadDelete
        ? gt`Delete (${{ count: plan.delete.length }})…`
        : gt`Delete (${{ count: plan.delete.length }})`
      : gt({ context: "verb, delete the thread" })`Delete`;

  const primaryDisabled =
    busy ||
    (primaryIsUnsettle
      ? plan.unsettle.length === 0 || !plan.canTriageUnsettle
      : plan.settle.length === 0 || !plan.canTriageSettle);
  const archiveDisabled = busy || plan.archive.length === 0 || !plan.canOperateArchive;
  const deleteDisabled = busy || plan.delete.length === 0 || !plan.canOperateDelete;

  const archiveTooltip =
    selectedCount === 0
      ? gt({ context: "verb, archive the thread" })`Archive`
      : plan.archive.length === 0
        ? gt`Running threads cannot be archived`
        : !plan.canOperateArchive
          ? gt`This connection cannot change one or more selected threads.`
          : gt`Archive (${{ count: plan.archive.length }})`;

  const groups = selectedCount > 0 ? joinableGroups(visibleSelectedThreads) : null;
  const anyGrouped = visibleSelectedThreads.some((thread) => thread.group);
  const hasStatusItems =
    (!primaryIsUnsettle && plan.unsettle.length > 0) ||
    plan.snooze.length > 0 ||
    plan.unsnooze.length > 0 ||
    plan.pin.length > 0 ||
    plan.unpin.length > 0 ||
    plan.markUnread.length > 0;
  const hasOrganizeItems = plan.supportedTitleRegenCount > 0 || groups !== null;
  const hasMoreActions = hasStatusItems || hasOrganizeItems;
  const snoozeEnvironmentId = plan.snooze[0]?.environmentId;

  return (
    <div
      role="region"
      aria-label={gt`Selected threads`}
      data-testid="sidebar-selection-bar"
      className="@container shrink-0 select-none border-t border-sidebar-border/80 bg-sidebar px-(--sidebar-content-inset) py-2"
    >
      <div className="flex flex-wrap items-center gap-1">
        <SharedTooltipTrigger
          label={gt`Cancel selection`}
          render={
            <Button
              touchTarget="padded"
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Cancel selection`}
              disabled={busy}
              onClick={props.onCancel}
            />
          }
        >
          <XIcon />
        </SharedTooltipTrigger>
        <span
          role="status"
          className="min-w-0 flex-[1_0_5rem] text-xs font-medium text-sidebar-foreground tabular-nums"
        >
          {countLabel}
        </span>
        <Button
          touchTarget="padded"
          type="button"
          size="xs-multiline"
          className="max-w-full"
          variant="ghost"
          disabled={busy || props.orderedThreadKeys.length === 0}
          onClick={props.onToggleSelectAll}
        >
          <span className="grid">
            <span className="col-start-1 row-start-1">
              {allVisibleSelected ? deselectAllLabel : selectAllLabel}
            </span>
            <span aria-hidden="true" className="invisible col-start-1 row-start-1">
              {allVisibleSelected ? selectAllLabel : deselectAllLabel}
            </span>
          </span>
        </Button>
      </div>
      <div className="mt-1.5 grid grid-cols-[1fr_1fr_auto_auto] items-center gap-1 @max-[14rem]:grid-cols-[minmax(0,1fr)_auto] @max-[14rem]:grid-flow-col @max-[14rem]:grid-rows-2">
        <Button
          touchTarget="padded"
          type="button"
          size="xs-multiline"
          variant="outline"
          className="min-w-0 h-full"
          disabled={primaryDisabled}
          onClick={() =>
            primaryIsUnsettle ? props.onUnsettle(plan.unsettle) : props.onSettle(plan.settle)
          }
        >
          {primaryIsUnsettle ? <Undo2Icon /> : <CheckIcon />}
          <span className="min-w-0 wrap-anywhere">
            {primaryIsUnsettle ? unsettleLabel : settleLabel}
          </span>
        </Button>
        <SharedTooltipTrigger
          disabled={false}
          side="bottom"
          label={archiveTooltip}
          render={
            <span className="flex h-full min-w-0">
              <Button
                touchTarget="padded"
                type="button"
                size="xs-multiline"
                variant="outline"
                className="w-full min-w-0"
                disabled={archiveDisabled}
                onClick={() => props.onArchive(plan.archive)}
              >
                <ArchiveIcon />
                <span className="min-w-0 wrap-anywhere">{archiveLabel}</span>
              </Button>
            </span>
          }
        />
        <SharedTooltipTrigger
          side="bottom"
          label={deleteLabel}
          render={
            <Button
              touchTarget="padded"
              type="button"
              size="icon-xs"
              variant="destructive-outline"
              aria-label={deleteLabel}
              disabled={deleteDisabled}
              onClick={() => props.onDelete(plan.delete)}
            />
          }
        >
          <Trash2Icon />
        </SharedTooltipTrigger>
        <Menu
          onOpenChange={(open) => {
            if (open && snoozeEnvironmentId) {
              setSnoozePresets(
                resolveSnoozePresets(
                  new Date(),
                  props.timestampFormat,
                  snoozeEnvironmentId,
                  messages,
                ),
              );
            }
          }}
        >
          <MenuTrigger
            render={
              <Button
                touchTarget="padded"
                type="button"
                size="icon-xs"
                variant="outline"
                aria-label={gt`More actions`}
                disabled={busy || !hasMoreActions}
              />
            }
          >
            <MoreHorizontalIcon />
          </MenuTrigger>
          <MenuPopup side="top" align="end">
            {!primaryIsUnsettle && plan.unsettle.length > 0 ? (
              <MenuItem
                disabled={!plan.canTriageUnsettle}
                onClick={() => props.onUnsettle(plan.unsettle)}
              >
                <Undo2Icon />
                <MenuItemLabel>{unsettleLabel}</MenuItemLabel>
              </MenuItem>
            ) : null}
            {plan.snooze.length > 0 ? (
              <MenuSub>
                <MenuSubTrigger disabled={!plan.canTriageSnooze}>
                  <ClockIcon />
                  <MenuItemLabel>{snoozeLabel}</MenuItemLabel>
                </MenuSubTrigger>
                <MenuSubPopup>
                  {snoozePresets.map((preset) => (
                    <MenuItem
                      key={preset.id}
                      disabled={!plan.canTriageSnooze}
                      onClick={() => {
                        if (!snoozeEnvironmentId) return;
                        const choice = pickSnoozePreset(
                          snoozePresets,
                          preset.id,
                          props.timestampFormat,
                          snoozeEnvironmentId,
                          messages,
                        );
                        if (choice) props.onSnooze(plan.snooze, choice);
                      }}
                    >
                      <MenuItemLabel>{preset.label}</MenuItemLabel>
                      <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
                    </MenuItem>
                  ))}
                  {snoozePresets.length > 0 ? <MenuSeparator /> : null}
                  <MenuItem
                    disabled={!plan.canTriageSnooze}
                    onClick={() => props.onSnoozeCustom(plan.snooze)}
                  >
                    <MenuItemLabel>{gt`Custom…`}</MenuItemLabel>
                  </MenuItem>
                </MenuSubPopup>
              </MenuSub>
            ) : null}
            {plan.unsnooze.length > 0 ? (
              <MenuItem
                disabled={!plan.canTriageUnsnooze}
                onClick={() => props.onUnsnooze(plan.unsnooze)}
              >
                <AlarmClockOffIcon />
                <MenuItemLabel>{wakeLabel}</MenuItemLabel>
              </MenuItem>
            ) : null}
            {plan.pin.length > 0 ? (
              <MenuItem disabled={!plan.canOperatePin} onClick={() => props.onPin(plan.pin)}>
                <PinIcon />
                <MenuItemLabel>{pinLabel}</MenuItemLabel>
              </MenuItem>
            ) : null}
            {plan.unpin.length > 0 ? (
              <MenuItem disabled={!plan.canOperateUnpin} onClick={() => props.onUnpin(plan.unpin)}>
                <PinOffIcon />
                <MenuItemLabel>{unpinLabel}</MenuItemLabel>
              </MenuItem>
            ) : null}
            {plan.markUnread.length > 0 ? (
              <MenuItem onClick={() => props.onMarkUnread(plan.markUnread)}>
                <MailOpenIcon />
                <MenuItemLabel>{markUnreadLabel}</MenuItemLabel>
              </MenuItem>
            ) : null}
            {hasStatusItems && hasOrganizeItems ? <MenuSeparator /> : null}
            {plan.supportedTitleRegenCount > 0 ? (
              plan.regenerateTitle.length === 0 ? (
                <MenuItem disabled>
                  <RefreshCwIcon />
                  <MenuItemLabel>
                    {gt`Regenerating… (${{ count: plan.supportedTitleRegenCount }})`}
                  </MenuItemLabel>
                </MenuItem>
              ) : (
                <MenuItem
                  disabled={!plan.canOperateTitleRegen}
                  onClick={() => props.onRegenerateTitles(plan.regenerateTitle)}
                >
                  <RefreshCwIcon />
                  <MenuItemLabel>{regenerateTitleLabel}</MenuItemLabel>
                </MenuItem>
              )
            ) : null}
            {groups !== null ? (
              <>
                {groups.length === 0 ? (
                  <MenuItem
                    disabled={!plan.canOperateGroup}
                    onClick={() => props.onOpenGroupDialog(visibleSelectedThreads)}
                  >
                    <ListTreeIcon />
                    <MenuItemLabel>
                      {anyGrouped ? gt`Move to group…` : gt`Add to group…`}
                    </MenuItemLabel>
                  </MenuItem>
                ) : (
                  <MenuSub>
                    <MenuSubTrigger disabled={!plan.canOperateGroup}>
                      <ListTreeIcon />
                      <MenuItemLabel>
                        {anyGrouped ? gt`Move to group` : gt`Add to group`}
                      </MenuItemLabel>
                    </MenuSubTrigger>
                    <MenuSubPopup>
                      {groups.map((group) => (
                        <MenuItem
                          key={group.id}
                          disabled={!plan.canOperateGroup}
                          onClick={() => props.onJoinGroup(visibleSelectedThreads, group)}
                        >
                          <MenuItemLabel>{group.name}</MenuItemLabel>
                        </MenuItem>
                      ))}
                      <MenuSeparator />
                      <MenuItem
                        disabled={!plan.canOperateGroup}
                        onClick={() => props.onOpenGroupDialog(visibleSelectedThreads)}
                      >
                        <MenuItemLabel>{gt`New group…`}</MenuItemLabel>
                      </MenuItem>
                    </MenuSubPopup>
                  </MenuSub>
                )}
                {anyGrouped ? (
                  <MenuItem
                    disabled={!plan.canOperateGroup}
                    onClick={() => props.onUngroup(visibleSelectedThreads)}
                  >
                    <UngroupIcon />
                    <MenuItemLabel>{gt`Remove from group`}</MenuItemLabel>
                  </MenuItem>
                ) : null}
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}
