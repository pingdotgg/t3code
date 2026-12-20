import { useAtomValue } from "@effect/atom-react";
import {
  countOpenCircuits,
  countWatchdogAttention,
  withBotTarget,
} from "@t3tools/client-runtime/bot";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { BotIconId, EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { BookMarkedIcon, ChevronDownIcon, ChevronRightIcon, SettingsIcon } from "lucide-react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotMemoryInstructionsPanel, type BotMemoryTab } from "./BotMemoryInstructionsPanel";
import { BotPetIcon } from "./BotPetIcon";

export function BotSettingsPanel({
  environmentId,
  botName,
  botIcon,
  memoryTab,
  onMemoryTabChange,
  collapsible = false,
  forceExpanded = false,
  onExpandedChange,
  onOpenMemory,
  onOpenWatchdog,
}: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly botIcon?: BotIconId | null | undefined;
  readonly memoryTab: BotMemoryTab;
  readonly onMemoryTabChange: (tab: BotMemoryTab) => void;
  readonly collapsible?: boolean | undefined;
  readonly forceExpanded?: boolean | undefined;
  readonly onExpandedChange?: ((expanded: boolean) => void) | undefined;
  readonly onOpenMemory?: (() => void) | undefined;
  readonly onOpenWatchdog?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const serverConfigs = useServerConfigs();
  const settings = serverConfigs.get(environmentId)?.settings;
  const globalSupervision = settings?.botGlobalSupervision ?? false;
  const resolvedIcon = settings?.botIcon ?? botIcon;
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [savingSupervision, setSavingSupervision] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [storedExpanded, setStoredExpanded] = useLocalStorage(
    `bot-details-config-expanded:${environmentId}`,
    false,
    Schema.Boolean,
  );
  const expanded = !collapsible || forceExpanded || storedExpanded;
  const watchdogQuery = useEnvironmentQuery(
    !memoryOpen ? serverEnvironment.botWatchdogSnapshot({ environmentId, input: {} }) : null,
  );
  const watchdog = watchdogQuery.data ?? null;
  const watchdogTargets = withBotTarget(watchdog?.botTarget, watchdog?.targets ?? []);
  const openCircuits = countOpenCircuits(watchdogTargets);
  const attentionCount = countWatchdogAttention(watchdogTargets);
  const intervalSeconds = watchdog?.tier1IntervalSeconds ?? 45;
  const watchdogOff = watchdog === null || watchdog.enabled === false;
  const watchdogHasAlert =
    !watchdogQuery.isPending &&
    watchdogQuery.error === null &&
    !watchdogOff &&
    (openCircuits > 0 || attentionCount > 0);
  const watchdogDotClass =
    watchdogQuery.isPending || watchdogQuery.error !== null || watchdogOff
      ? "bg-muted-foreground/40"
      : openCircuits > 0
        ? "bg-destructive"
        : attentionCount > 0
          ? "bg-warning"
          : "bg-success";
  const watchdogTextClass =
    watchdogQuery.isPending || watchdogQuery.error !== null || watchdogOff
      ? "text-muted-foreground"
      : openCircuits > 0
        ? "text-destructive-foreground"
        : attentionCount > 0
          ? "text-warning-foreground"
          : "text-muted-foreground";
  const watchdogLabel = watchdogQuery.isPending
    ? gt`Checking…`
    : watchdogQuery.error !== null
      ? gt`Unavailable`
      : watchdogOff
        ? gt`Off`
        : openCircuits > 0
          ? gt`${{ count: openCircuits }} auto-retry paused`
          : attentionCount > 0
            ? gt`${{ count: attentionCount }} attention`
            : gt`Healthy`;
  const supervisionLabel = globalSupervision
    ? gt`Supervise all active threads`
    : gt`Only threads I @-mention`;
  const supervisionTooltip = globalSupervision
    ? gt`Automatically supervise every active thread on this environment.`
    : gt`Supervise threads you @-mention or threads started by ${{ name: botName }}.`;
  const watchdogTooltip = gt`Health check every ${{ seconds: intervalSeconds }}s · pauses auto-retry after 3 failures`;

  const toggleSupervision = async (next: boolean) => {
    if (!canUpdateSettings || savingSupervision) return;
    setSavingSupervision(true);
    const result = await updateSettings({
      environmentId,
      input: { patch: { botGlobalSupervision: next } },
    });
    setSavingSupervision(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update supervision`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const toggleExpanded = () => {
    const next = !expanded;
    setStoredExpanded(next);
    onExpandedChange?.(next);
  };

  const openMemory = () => {
    if (onOpenMemory !== undefined) {
      onOpenMemory();
      return;
    }
    setMemoryOpen(true);
  };

  if (memoryOpen) {
    return (
      <BotMemoryInstructionsPanel
        environmentId={environmentId}
        activeTab={memoryTab}
        onTabChange={onMemoryTabChange}
        onBack={() => setMemoryOpen(false)}
      />
    );
  }

  return (
    <div data-bot-settings-panel className="flex min-w-0 flex-col px-2 pt-2 pb-2">
      <div className="flex min-w-0 items-center gap-0.5">
        {collapsible ? (
          <ThreadDetailsControl
            part="row"
            aria-expanded={expanded}
            onClick={toggleExpanded}
            className="min-w-0 flex-1"
          >
            <BotPetIcon icon={resolvedIcon} />
            <span
              data-privacy="title"
              className={cn(
                THREAD_DETAILS_PANEL_LABEL_CLASS,
                "min-w-0 truncate text-sm font-semibold text-foreground",
              )}
            >
              {botName}
            </span>
            {!expanded && watchdogHasAlert ? (
              <span
                aria-hidden
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  openCircuits > 0 ? "bg-destructive" : "bg-warning",
                )}
              />
            ) : null}
            <ChevronDownIcon
              aria-hidden
              strokeWidth={1.5}
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform",
                expanded && "rotate-180",
              )}
            />
          </ThreadDetailsControl>
        ) : (
          <div className="flex h-8 min-w-0 flex-1 items-center gap-2 px-2.5">
            <BotPetIcon icon={resolvedIcon} />
            <span
              data-privacy="title"
              className={cn(
                THREAD_DETAILS_PANEL_LABEL_CLASS,
                "min-w-0 flex-1 truncate text-sm font-semibold text-foreground",
              )}
            >
              {botName}
            </span>
          </div>
        )}
        <div className="flex shrink-0 items-center gap-0.5 pe-0.5">
          {collapsible ? (
            <SharedTooltipTrigger
              label={gt`Memory & instructions`}
              render={<span className="flex" />}
            >
              <ThreadDetailsControl
                part="icon"
                aria-label={gt`Memory & instructions`}
                onClick={openMemory}
              >
                <BookMarkedIcon
                  className={THREAD_DETAILS_PANEL_ICON_CLASS}
                  aria-hidden
                  strokeWidth={1.5}
                />
              </ThreadDetailsControl>
            </SharedTooltipTrigger>
          ) : null}
          <SharedTooltipTrigger label={gt`Open full settings`} render={<span className="flex" />}>
            <ThreadDetailsControl
              part="icon"
              aria-label={gt`Open full settings`}
              render={<Link to="/settings/labs" hash="bot-beta" />}
            >
              <SettingsIcon
                className={THREAD_DETAILS_PANEL_ICON_CLASS}
                aria-hidden
                strokeWidth={1.5}
              />
            </ThreadDetailsControl>
          </SharedTooltipTrigger>
        </div>
      </div>

      {expanded ? (
        <div className="mt-1 flex min-w-0 flex-col gap-0.5">
          <div className="flex min-h-8 min-w-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1">
            <SharedTooltipTrigger
              render={<span className="min-w-0 truncate text-xs text-foreground/85" />}
              label={supervisionTooltip}
            >
              {supervisionLabel}
            </SharedTooltipTrigger>
            <Switch
              size="sm"
              checked={globalSupervision}
              disabled={!canUpdateSettings || savingSupervision}
              aria-label={gt`Supervision scope`}
              onCheckedChange={(checked) => void toggleSupervision(Boolean(checked))}
            />
          </div>

          {onOpenWatchdog !== undefined ? (
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  part="row"
                  onClick={onOpenWatchdog}
                  className="justify-between"
                />
              }
              label={watchdogTooltip}
            >
              <span className="min-w-0 truncate text-xs text-foreground/85">
                {gt`Background watchdog`}
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                <span
                  aria-hidden
                  className={cn("size-1.5 shrink-0 rounded-full", watchdogDotClass)}
                />
                <span className={cn("text-2xs font-medium", watchdogTextClass)}>
                  {watchdogLabel}
                </span>
                <ChevronRightIcon
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden
                  strokeWidth={1.5}
                />
              </span>
            </SharedTooltipTrigger>
          ) : (
            <SharedTooltipTrigger
              render={
                <div className="flex h-8 min-w-0 items-center justify-between gap-2 rounded-lg px-2.5 text-xs" />
              }
              label={watchdogTooltip}
            >
              <span className="min-w-0 truncate text-foreground/85">{gt`Background watchdog`}</span>
              <span className="flex shrink-0 items-center gap-1.5">
                <span
                  aria-hidden
                  className={cn("size-1.5 shrink-0 rounded-full", watchdogDotClass)}
                />
                <span className={cn("text-2xs font-medium", watchdogTextClass)}>
                  {watchdogLabel}
                </span>
              </span>
            </SharedTooltipTrigger>
          )}

          {!collapsible ? (
            <ThreadDetailsControl part="row" onClick={openMemory} className="justify-between">
              <span className="flex min-w-0 items-center gap-2 text-xs text-foreground/85">
                <BookMarkedIcon
                  className={THREAD_DETAILS_PANEL_ICON_CLASS}
                  aria-hidden
                  strokeWidth={1.5}
                />
                <span className="truncate">{gt`Memory & instructions`}</span>
              </span>
              <ChevronRightIcon
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden
                strokeWidth={1.5}
              />
            </ThreadDetailsControl>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
