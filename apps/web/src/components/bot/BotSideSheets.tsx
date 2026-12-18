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
import { useState, type ReactNode } from "react";

import { useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotMemoryInstructionsPanel, type BotMemoryTab } from "./BotMemoryInstructionsPanel";
import { BotPetIcon } from "./BotPetIcon";

export type BotSideSheet = "memory" | "settings";

function SheetSection({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-1.5">
      <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
      {children}
    </section>
  );
}

export function BotSideSheets({
  environmentId,
  botName,
  botIcon,
  open,
  onOpenChange,
  memoryTab,
  onMemoryTabChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly botIcon?: BotIconId | null | undefined;
  readonly open: BotSideSheet | null;
  readonly onOpenChange: (sheet: BotSideSheet | null) => void;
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
  const watchdogQuery = useEnvironmentQuery(
    open === "settings"
      ? serverEnvironment.botWatchdogSnapshot({ environmentId, input: {} })
      : null,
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

  const closeSheet = () => onOpenChange(null);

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

  return (
    <>
      <Sheet
        open={open === "memory"}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) closeSheet();
        }}
      >
        <SheetPopup side="right" className="max-w-[24.75rem]">
          <SheetHeader className="sr-only">
            <SheetTitle>{gt`Memory & instructions`}</SheetTitle>
          </SheetHeader>
          <div className="flex shrink-0 items-center border-b border-border/60 px-4 py-3 pr-12">
            <h2 className="text-sm font-semibold text-foreground">{gt`Memory & instructions`}</h2>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <BotMemoryInstructionsPanel
              environmentId={environmentId}
              activeTab={memoryTab}
              onTabChange={onMemoryTabChange}
            />
          </div>
        </SheetPopup>
      </Sheet>

      <Sheet
        open={open === "settings"}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) closeSheet();
        }}
      >
        <SheetPopup side="right" className="max-w-[24.75rem]">
          <SheetHeader className="sr-only">
            <SheetTitle>{gt`Bot settings`}</SheetTitle>
          </SheetHeader>
          <div className="flex shrink-0 items-center border-b border-border/60 px-4 py-3 pr-12">
            <h2 className="text-sm font-semibold text-foreground">{gt`Bot settings`}</h2>
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
            <SheetSection label={gt`Identity`}>
              <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg bg-muted/50 px-3 py-2.5">
                <span className="flex min-w-0 items-center gap-2">
                  <BotPetIcon icon={resolvedIcon} />
                  <strong
                    data-privacy="title"
                    className="min-w-0 truncate text-sm font-medium text-foreground"
                  >
                    {botName}
                  </strong>
                </span>
                <span className="shrink-0 text-2xs text-muted-foreground">{gt`Name & icon`}</span>
              </div>
            </SheetSection>

            <SheetSection label={gt`Supervision scope`}>
              <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg bg-muted/50 px-3 py-2.5">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-xs font-medium text-foreground">
                    {globalSupervision
                      ? gt`Supervise all active threads`
                      : gt`Only threads I @-mention`}
                  </span>
                  <span className="text-2xs leading-relaxed text-muted-foreground">
                    {globalSupervision
                      ? gt`Automatically supervise every active thread on this environment.`
                      : gt`Supervise threads you @-mention or threads started by ${{ name: botName }}.`}
                  </span>
                </div>
                <Switch
                  checked={globalSupervision}
                  disabled={!canUpdateSettings || savingSupervision}
                  aria-label={gt`Supervision scope`}
                  onCheckedChange={(checked) => void toggleSupervision(Boolean(checked))}
                />
              </div>
            </SheetSection>

            <SheetSection label={gt`Background watchdog`}>
              <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg bg-muted/50 px-3 py-2.5">
                <span className="text-xs leading-relaxed text-foreground">
                  {gt`Health check every ${{ seconds: intervalSeconds }}s · pauses auto-retry after 3 failures`}
                </span>
                <Badge variant={watchdogVariant} size="sm">
                  {watchdogLabel}
                </Badge>
              </div>
            </SheetSection>

            <div className="flex justify-start">
              <Button
                size="sm"
                variant="outline"
                render={<Link to="/settings/labs" hash="bot-beta" />}
              >
                {gt`Open full settings`}
              </Button>
            </div>
          </div>
        </SheetPopup>
      </Sheet>
    </>
  );
}
