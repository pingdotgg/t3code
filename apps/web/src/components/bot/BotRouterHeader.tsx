import type { BotSupervisionLaneSummary, ThreadId } from "@t3tools/contracts";
import { useGT, plural, part } from "gt-react";
import { ArrowLeftIcon, BookMarkedIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BotPetIcon } from "./BotPetIcon";
import { BOT_TOPBAR_ROW_CLASS } from "./botTopbar";

function laneDotClass(lane: BotSupervisionLaneSummary): string {
  return lane.laneStatus === "failed" ? "bg-destructive" : "bg-success";
}

function ActiveLanesPill({
  lanes,
  onOpenLane,
}: {
  readonly lanes: ReadonlyArray<BotSupervisionLaneSummary>;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}) {
  const gt = useGT();
  if (lanes.length === 0) return null;
  const label = gt`${plural(
    { count: lanes.length },
    {
      one: part`${{ count: lanes.length }} active task`,
      other: part`${{ count: lanes.length }} active tasks`,
    },
  )}`;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="xs-pill"
            variant="secondary"
            className="shrink-0 [-webkit-app-region:no-drag]"
            aria-label={label}
          />
        }
      >
        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
        <span className="max-sm:hidden">{label}</span>
        <span className="hidden tabular-nums max-sm:inline">{lanes.length}</span>
      </MenuTrigger>
      <MenuPopup align="start" width="content">
        {lanes.map((lane) => (
          <MenuItem key={String(lane.targetThreadId)} onClick={() => onOpenLane(lane.laneThreadId)}>
            <span
              aria-hidden
              className={cn("size-1.5 shrink-0 rounded-full", laneDotClass(lane))}
            />
            <span data-privacy="title" className="min-w-0 truncate">
              {lane.targetTitle}
            </span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

export function BotRouterHeaderAddon({
  lanes,
  environmentSelector,
  onOpenLane,
}: {
  readonly lanes: ReadonlyArray<BotSupervisionLaneSummary>;
  readonly environmentSelector: React.ReactNode;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ActiveLanesPill lanes={lanes} onOpenLane={onOpenLane} />
      {environmentSelector}
    </span>
  );
}

export function BotRouterHeaderTrailing({ onOpenLedger }: { readonly onOpenLedger: () => void }) {
  const gt = useGT();
  return (
    <span className="flex min-w-0 shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
      <SharedTooltipTrigger
        label={gt`Ledger`}
        side="bottom"
        render={<span className="flex shrink-0" />}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="shrink-0 [-webkit-app-region:no-drag]"
          aria-label={gt`Ledger`}
          onClick={onOpenLedger}
        >
          <BookMarkedIcon className="size-4" aria-hidden strokeWidth={1.5} />
        </Button>
      </SharedTooltipTrigger>
    </span>
  );
}

/** The Router's own single-row header while ChatView is loading, failed, or popped out. */
export function BotRouterFallbackHeader({
  botName,
  botIcon,
  addon,
  trailing,
}: {
  readonly botName: string;
  readonly botIcon: Parameters<typeof BotPetIcon>[0]["icon"];
  readonly addon: React.ReactNode;
  readonly trailing: React.ReactNode;
}) {
  const gt = useGT();
  const navigateToMainApp = useNavigateToMainApp();
  return (
    <header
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
