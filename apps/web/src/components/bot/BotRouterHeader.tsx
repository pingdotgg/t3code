import {
  BOT_SUPERVISION_LANE_ERROR_LABEL,
  compareBotSupervisionLanes,
  formatBotSupervisionLaneHeadline,
  hasBotSupervisionLaneError,
  resolveBotSupervisionLaneHeadline,
  summarizeBotSupervisionLanes,
} from "@t3tools/client-runtime/bot-inbox";
import type { BotSupervisionLaneSummary, ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, BookMarkedIcon, SettingsIcon } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";

import { BOT_LANE_DOT_CLASS, botLaneDotClass } from "../../lib/bot";
import { cn } from "../../lib/utils";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BotPetIcon } from "./BotPetIcon";
import { BOT_TOPBAR_ROW_CLASS } from "./botTopbar";

function ActiveLanesPill({
  lanes,
  onOpenLane,
}: {
  readonly lanes: ReadonlyArray<BotSupervisionLaneSummary>;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}) {
  const m = useMessages();
  const headline = resolveBotSupervisionLaneHeadline(summarizeBotSupervisionLanes(lanes));
  if (headline === null) return null;
  const sortedLanes = [...lanes].toSorted(compareBotSupervisionLanes);
  const { count } = headline;
  const dotClass = BOT_LANE_DOT_CLASS[headline.state];
  const label = formatBotSupervisionLaneHeadline(headline, m);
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
        <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
        <span className="max-sm:hidden">{label}</span>
        <span className="hidden tabular-nums max-sm:inline">{count}</span>
      </MenuTrigger>
      <MenuPopup align="start" width="content">
        {sortedLanes.map((lane) => (
          <MenuItem key={String(lane.targetThreadId)} onClick={() => onOpenLane(lane.laneThreadId)}>
            <span
              aria-hidden
              className={cn("size-1.5 shrink-0 rounded-full", botLaneDotClass(lane))}
            />
            <span data-privacy="title" className="min-w-0 flex-1 truncate">
              {lane.targetTitle}
            </span>
            {hasBotSupervisionLaneError(lane) ? (
              <span className="shrink-0 text-2xs font-medium text-warning-foreground">
                {m(BOT_SUPERVISION_LANE_ERROR_LABEL)}
              </span>
            ) : null}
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
  const navigate = useNavigate();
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
      <SharedTooltipTrigger
        label={gt`Bot settings`}
        side="bottom"
        render={<span className="flex shrink-0" />}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="shrink-0 [-webkit-app-region:no-drag]"
          aria-label={gt`Bot settings`}
          onClick={() => void navigate({ to: "/settings/bot" })}
        >
          <SettingsIcon className="size-4" aria-hidden strokeWidth={1.5} />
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
