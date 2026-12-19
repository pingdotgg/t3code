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
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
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
  const watchdogVariant: "error" | "warning" | "success" | "secondary" =
    watchdogQuery.isPending || watchdogQuery.error !== null || watchdogOff
      ? "secondary"
      : openCircuits > 0
        ? "error"
        : attentionCount > 0
          ? "warning"
          : "success";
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
    <div data-bot-settings-panel className="flex min-w-0 flex-col text-xs">
      <div className="flex min-h-11 items-center gap-2 border-b border-border/60 px-4 py-1.5">
        {collapsible ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={toggleExpanded}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md -ms-1.5 px-1.5 py-1 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <BotPetIcon icon={resolvedIcon} />
            <strong
              data-privacy="title"
              className="max-w-[45%] shrink-0 truncate text-sm font-semibold text-foreground"
            >
              {botName}
            </strong>
            {!expanded ? (
              <>
                <span className="min-w-0 truncate text-xs text-muted-foreground">
                  {supervisionLabel}
                </span>
                {watchdogHasAlert ? (
                  <Badge variant={watchdogVariant} size="sm" className="shrink-0">
                    {watchdogLabel}
                  </Badge>
                ) : null}
              </>
            ) : null}
            <ChevronDownIcon
              aria-hidden
              strokeWidth={1.5}
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform",
                expanded && "rotate-180",
              )}
            />
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <BotPetIcon icon={resolvedIcon} />
            <strong
              data-privacy="title"
              className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground"
            >
              {botName}
            </strong>
          </div>
        )}
        <div className="flex shrink-0 items-center gap-1 -me-1">
          {collapsible ? (
            <SharedTooltipTrigger
              label={gt`Memory & instructions`}
              render={<span className="flex" />}
            >
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Memory & instructions`}
                onClick={openMemory}
              >
                <BookMarkedIcon className="size-4" aria-hidden strokeWidth={1.5} />
              </Button>
            </SharedTooltipTrigger>
          ) : null}
          <SharedTooltipTrigger label={gt`Open full settings`} render={<span className="flex" />}>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Open full settings`}
              render={<Link to="/settings/labs" hash="bot-beta" />}
            >
              <SettingsIcon className="size-4" aria-hidden strokeWidth={1.5} />
            </Button>
          </SharedTooltipTrigger>
        </div>
      </div>

      {expanded ? (
        <div
          className={cn(
            "flex min-w-0 flex-col divide-y divide-border/50",
            collapsible && "border-b border-border/60 bg-muted/20",
          )}
        >
          <div className="flex min-h-10 items-center justify-between gap-3 px-4 py-2">
            <SharedTooltipTrigger
              render={<span className="min-w-0 truncate text-foreground" />}
              label={supervisionTooltip}
            >
              {supervisionLabel}
            </SharedTooltipTrigger>
            <Switch
              checked={globalSupervision}
              disabled={!canUpdateSettings || savingSupervision}
              aria-label={gt`Supervision scope`}
              onCheckedChange={(checked) => void toggleSupervision(Boolean(checked))}
            />
          </div>

          {onOpenWatchdog !== undefined ? (
            <SharedTooltipTrigger
              render={
                <button
                  type="button"
                  onClick={onOpenWatchdog}
                  className="flex min-h-10 w-full cursor-pointer items-center justify-between gap-3 px-4 py-2 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
              label={watchdogTooltip}
            >
              <span className="text-foreground">{gt`Background watchdog`}</span>
              <span className="flex shrink-0 items-center gap-1.5">
                <Badge variant={watchdogVariant} size="sm">
                  {watchdogLabel}
                </Badge>
                <ChevronRightIcon
                  className="size-3.5 text-muted-foreground"
                  aria-hidden
                  strokeWidth={1.5}
                />
              </span>
            </SharedTooltipTrigger>
          ) : (
            <SharedTooltipTrigger
              render={
                <div className="flex min-h-10 items-center justify-between gap-3 px-4 py-2" />
              }
              label={watchdogTooltip}
            >
              <span className="text-foreground">{gt`Background watchdog`}</span>
              <Badge variant={watchdogVariant} size="sm">
                {watchdogLabel}
              </Badge>
            </SharedTooltipTrigger>
          )}

          {!collapsible ? (
            <button
              type="button"
              onClick={openMemory}
              className="flex min-h-10 w-full cursor-pointer items-center justify-between gap-3 px-4 py-2 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span className="flex min-w-0 items-center gap-2 text-foreground">
                <BookMarkedIcon
                  className="size-4 shrink-0 text-muted-foreground"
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
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
