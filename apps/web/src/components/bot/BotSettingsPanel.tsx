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
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { BookMarkedIcon, SettingsIcon } from "lucide-react";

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
}: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly botIcon?: BotIconId | null | undefined;
  readonly memoryTab: BotMemoryTab;
  readonly onMemoryTabChange: (tab: BotMemoryTab) => void;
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
  const watchdogQuery = useEnvironmentQuery(
    !memoryOpen ? serverEnvironment.botWatchdogSnapshot({ environmentId, input: {} }) : null,
  );
  const watchdog = watchdogQuery.data ?? null;
  const watchdogTargets = withBotTarget(watchdog?.botTarget, watchdog?.targets ?? []);
  const openCircuits = countOpenCircuits(watchdogTargets);
  const attentionCount = countWatchdogAttention(watchdogTargets);
  const intervalSeconds = watchdog?.tier1IntervalSeconds ?? 45;
  const watchdogOff = watchdog === null || watchdog.enabled === false;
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
    <div className="flex min-w-0 flex-col divide-y divide-border/60 text-xs">
      <div className="flex items-center gap-2 px-3 py-2">
        <BotPetIcon icon={resolvedIcon} />
        <strong data-privacy="title" className="min-w-0 flex-1 truncate text-sm font-medium">
          {botName}
        </strong>
        <SharedTooltipTrigger label={gt`Open full settings`} render={<span className="flex" />}>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Open full settings`}
            render={<Link to="/settings/labs" hash="bot-beta" />}
          >
            <SettingsIcon aria-hidden />
          </Button>
        </SharedTooltipTrigger>
      </div>
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <SharedTooltipTrigger
          render={<span />}
          label={
            globalSupervision
              ? gt`Automatically supervise every active thread on this environment.`
              : gt`Supervise threads you @-mention or threads started by ${{ name: botName }}.`
          }
        >
          {globalSupervision ? gt`Supervise all active threads` : gt`Only threads I @-mention`}
        </SharedTooltipTrigger>
        <Switch
          checked={globalSupervision}
          disabled={!canUpdateSettings || savingSupervision}
          aria-label={gt`Supervision scope`}
          onCheckedChange={(checked) => void toggleSupervision(Boolean(checked))}
        />
      </div>
      <SharedTooltipTrigger
        render={<div className="flex items-center justify-between gap-2 px-3 py-2" />}
        label={gt`Health check every ${{ seconds: intervalSeconds }}s · pauses auto-retry after 3 failures`}
      >
        <span>{gt`Background watchdog`}</span>
        <Badge variant={watchdogVariant} size="sm">
          {watchdogLabel}
        </Badge>
      </SharedTooltipTrigger>
      <div className="flex p-1">
        <Button size="xs" variant="ghost" onClick={() => setMemoryOpen(true)}>
          <BookMarkedIcon aria-hidden />
          {gt`Memory & instructions`}
        </Button>
      </div>
    </div>
  );
}
