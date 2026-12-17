import { useGT } from "gt-react";
import { ArrowLeftIcon, BookMarkedIcon } from "lucide-react";
import type { RefObject } from "react";

import { cn } from "../../lib/utils";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BotPetIcon } from "./BotPetIcon";
import { BOT_TOPBAR_ROW_CLASS } from "./botTopbar";

function StatusPill({
  pendingCount,
  runningCount,
  supervisedCount,
  hasDanger,
  onOpenMissionPanel,
}: {
  readonly pendingCount: number;
  readonly runningCount: number;
  readonly supervisedCount: number;
  readonly hasDanger: boolean;
  readonly onOpenMissionPanel: (tab: "queue" | "fleet") => void;
}) {
  const gt = useGT();
  const needsAttention = pendingCount > 0;
  const dotClass = hasDanger
    ? "bg-destructive"
    : needsAttention
      ? "bg-warning"
      : runningCount > 0
        ? "bg-success"
        : "bg-muted-foreground/50";
  const label = needsAttention
    ? gt`${{ running: runningCount }} active · ${{ pending: pendingCount }} needs your call`
    : runningCount > 0
      ? gt`${{ active: runningCount }} active`
      : supervisedCount > 0
        ? gt`${{ total: supervisedCount }} supervised · All clear`
        : gt`Standing by`;
  const narrowCount = pendingCount > 0 ? pendingCount : runningCount;
  return (
    <Button
      type="button"
      size="xs-pill"
      variant="secondary"
      data-bot-details-trigger
      className="shrink-0 [-webkit-app-region:no-drag]"
      aria-label={label}
      onClick={() => onOpenMissionPanel(needsAttention ? "queue" : "fleet")}
    >
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
      <span className="max-sm:hidden">{label}</span>
      {narrowCount > 0 ? (
        <span className="hidden tabular-nums max-sm:inline">{narrowCount}</span>
      ) : null}
    </Button>
  );
}

export function BotRouterHeaderAddon({
  pendingCount,
  runningCount,
  supervisedCount,
  hasDanger = false,
  environmentSelector,
  onOpenMissionPanel,
}: {
  readonly pendingCount: number;
  readonly runningCount: number;
  readonly supervisedCount: number;
  readonly hasDanger?: boolean;
  readonly environmentSelector: React.ReactNode;
  readonly onOpenMissionPanel: (tab: "queue" | "fleet") => void;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <StatusPill
        pendingCount={pendingCount}
        runningCount={runningCount}
        supervisedCount={supervisedCount}
        hasDanger={hasDanger}
        onOpenMissionPanel={onOpenMissionPanel}
      />
      {environmentSelector}
    </span>
  );
}

export function BotRouterHeaderTrailing({
  memoryActive = false,
  onOpenMemory,
}: {
  readonly memoryActive?: boolean | undefined;
  readonly onOpenMemory: () => void;
}) {
  const gt = useGT();
  return (
    <span className="flex min-w-0 shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
      <Button
        type="button"
        variant={memoryActive ? "secondary" : "ghost"}
        size="xs"
        aria-pressed={memoryActive}
        data-bot-details-trigger
        className="shrink-0 [-webkit-app-region:no-drag]"
        aria-label={gt`Memory & instructions`}
        onClick={onOpenMemory}
      >
        <BookMarkedIcon className="size-4" aria-hidden strokeWidth={1.5} />
        <span className="max-sm:sr-only">{gt`Memory & instructions`}</span>
      </Button>
    </span>
  );
}

/** The Router's own single-row header while ChatView is loading, failed, or popped out. */
export function BotRouterFallbackHeader({
  botName,
  botIcon,
  addon,
  trailing,
  headerRef,
}: {
  readonly botName: string;
  readonly botIcon: Parameters<typeof BotPetIcon>[0]["icon"];
  readonly addon: React.ReactNode;
  readonly trailing: React.ReactNode;
  readonly headerRef?: RefObject<HTMLElement | null> | undefined;
}) {
  const gt = useGT();
  const navigateToMainApp = useNavigateToMainApp();
  return (
    <header
      ref={headerRef}
      data-chat-header
      className={cn(BOT_TOPBAR_ROW_CLASS, "relative @container/chat-header")}
    >
      <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2 overflow-hidden">
          <SharedTooltipTrigger
            label={gt`Return from ${{ name: botName }}`}
            side="bottom"
            render={<span className="flex shrink-0" />}
          >
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0 [-webkit-app-region:no-drag]"
              aria-label={gt`Return from ${{ name: botName }}`}
              onClick={() => void navigateToMainApp()}
            >
              <ArrowLeftIcon className="size-4" aria-hidden strokeWidth={1.5} />
            </Button>
          </SharedTooltipTrigger>
          <BotPetIcon icon={botIcon} />
          <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">{botName}</h2>
          {addon}
        </div>
        {trailing}
      </div>
    </header>
  );
}
