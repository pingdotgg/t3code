import { useAtomValue } from "@effect/atom-react";
import { buildBotRosterView } from "@t3tools/client-runtime/state/bot-platform";
import type { BotProfile, EnvironmentId } from "@t3tools/contracts";
import { useParams } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useEnvironmentQuery } from "~/state/query";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SidebarGroup, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { BotAvatar } from "./BotAvatar";
import { CreateBotDialog } from "./CreateBotDialog";
import { useBotList, useBotSessions, useOpenBotConversation } from "./useBotPlatform";

function UnreadDot({ className }: { readonly className?: string }) {
  const gt = useGT();
  return (
    <span
      role="status"
      aria-label={gt("Unread")}
      className={cn("size-1.5 shrink-0 rounded-full bg-primary", className)}
    />
  );
}

function PinnedBotTile({
  bot,
  active,
  onOpen,
}: {
  readonly bot: BotProfile;
  readonly active: boolean;
  readonly onOpen: () => void;
}) {
  return (
    <button
      type="button"
      data-active={active}
      onClick={onOpen}
      className="relative flex min-w-0 cursor-pointer flex-col items-center gap-1 rounded-lg border border-sidebar-border/60 bg-sidebar-control-surface px-1 pt-2 pb-1.5 outline-none transition-colors hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[active=true]:bg-sidebar-row-selected"
    >
      <BotAvatar avatar={bot.avatar} size="lg" primary={bot.isPrimary} />
      <span className="w-full truncate text-center text-2xs font-medium text-sidebar-foreground">
        {bot.name}
      </span>
      {bot.unread ? <UnreadDot className="absolute top-1.5 left-1.5" /> : null}
    </button>
  );
}

function BotRow({
  bot,
  active,
  onOpen,
}: {
  readonly bot: BotProfile;
  readonly active: boolean;
  readonly onOpen: () => void;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton size="lg" isActive={active} onClick={onOpen}>
        <BotAvatar avatar={bot.avatar} size="md" primary={bot.isPrimary} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sidebar-foreground">{bot.name}</span>
          {bot.description.length > 0 ? (
            <span className="truncate text-xs font-normal text-sidebar-muted-foreground">
              {bot.description}
            </span>
          ) : null}
        </span>
        {bot.unread ? <UnreadDot /> : null}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

export function BotsSidebarSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(true);
  const [creating, setCreating] = useState(false);
  const bots = useBotList(environmentId);
  const sections = useEnvironmentQuery(
    bots.supported ? botPlatformEnvironment.sectionsList({ environmentId, input: {} }) : null,
  );
  const sessions = useBotSessions(environmentId);
  const canCreate = useAtomValue(botPlatformEnvironment.botsCreate.permissionAtom(environmentId));
  const routeThreadId = useParams({ strict: false, select: (params) => params.threadId });
  const { openConversation } = useOpenBotConversation();

  // Servers without the bot platform skip or fail these queries; the sidebar then shows no Bots section.
  if (bots.data === null) return null;
  const roster = buildBotRosterView({
    bots: bots.data.bots.filter((bot) => !bot.hidden),
    sections: sections.data?.sections ?? [],
  });
  const activeBotId =
    routeThreadId === undefined
      ? null
      : (sessions.data?.sessions.find((session) => session.threadId === routeThreadId)?.botId ??
        null);
  const open = (bot: BotProfile) => void openConversation(environmentId, bot.id);
  const isEmpty = bots.data.bots.every((bot) => bot.deletedAt !== null || bot.hidden);
  if (isEmpty && !canCreate) return null;

  return (
    <SidebarGroup role="region" aria-label={gt("Bots")}>
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">
            <CollapsibleSectionHeader expanded={expanded} onClick={() => setExpanded(!expanded)}>
              <T>Bots</T>
            </CollapsibleSectionHeader>
          </div>
          {canCreate ? (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt("New bot")}
              onClick={() => setCreating(true)}
            >
              <PlusIcon />
            </Button>
          ) : null}
        </div>
        {expanded ? (
          <>
            {isEmpty && canCreate ? (
              <Button size="sm" variant="ghost-muted" onClick={() => setCreating(true)}>
                <PlusIcon />
                <T>New bot</T>
              </Button>
            ) : null}
            {roster.pinnedBots.length > 0 ? (
              <div className="grid grid-cols-4 gap-1.5 px-1">
                {roster.pinnedBots.map((bot) => (
                  <PinnedBotTile
                    key={bot.id}
                    bot={bot}
                    active={bot.id === activeBotId}
                    onOpen={() => open(bot)}
                  />
                ))}
              </div>
            ) : null}
            {roster.groupedSections
              .filter((group) => group.bots.length > 0)
              .map((group) => (
                <div key={group.section.id} className="flex flex-col">
                  <span className="px-2 pt-1.5 pb-0.5 text-3xs font-medium tracking-wide text-sidebar-muted-foreground uppercase">
                    {group.section.name}
                  </span>
                  <SidebarMenu>
                    {group.bots.map((bot) => (
                      <BotRow
                        key={bot.id}
                        bot={bot}
                        active={bot.id === activeBotId}
                        onOpen={() => open(bot)}
                      />
                    ))}
                  </SidebarMenu>
                </div>
              ))}
            {roster.ungroupedBots.length > 0 ? (
              <SidebarMenu>
                {roster.ungroupedBots.map((bot) => (
                  <BotRow
                    key={bot.id}
                    bot={bot}
                    active={bot.id === activeBotId}
                    onOpen={() => open(bot)}
                  />
                ))}
              </SidebarMenu>
            ) : null}
          </>
        ) : null}
        {creating ? (
          <CreateBotDialog
            environmentId={environmentId}
            open={creating}
            onOpenChange={setCreating}
          />
        ) : null}
      </div>
    </SidebarGroup>
  );
}
