import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import { resolveThreadWorkingStartedAt } from "@t3tools/client-runtime/state/models";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { BotIcon } from "lucide-react";
import { memo } from "react";

import { closeBotPane, openBotPane, useBotPaneStore } from "../../botPane";
import type { MessageResolver } from "../../i18n/messages";
import { shortcutLabelForCommand } from "../../keybindings";
import { cn } from "../../lib/utils";
import { deriveTimelineEntriesFromVisibleTurnItems, type TimelineEntry } from "../../session-logic";
import { botTargetAtom, botWorkspaceRootAtom } from "../../state/bot";
import { useQuietThreadShell, useTimelineVisibleTurnItems } from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { environmentThreadDetails } from "../../state/threads";
import { liveWorkEntryLabel, timelineEntryStartsResponse } from "../chat/MessagesTimeline.logic";
import { resolveThreadStatusPill } from "../Sidebar.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, useSidebar } from "../ui/sidebar";
import { WorkingDuration } from "./SidebarThreadRow";

// The bot's conversation never ends, so only the tail is read; the current step is always there.
const ACTIVITY_TURN_ITEM_TAIL = 40;

export const SidebarBotBand = memo(function SidebarBotBand() {
  const target = useAtomValue(botTargetAtom);
  return target === null ? null : <BotBand target={target} />;
});

/** Beside the open pane the button is its tab, which closes it. The mobile sheet only opens it. */
export function useBotPaneJoined() {
  const { isMobile, state } = useSidebar();
  const paneOpen = useBotPaneStore((store) => store.open);
  return paneOpen && !isMobile && state === "expanded";
}

export function BotBand({ target }: { readonly target: BotTarget }) {
  const gt = useGT();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const paneOpen = useBotPaneStore((store) => store.open);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcut = shortcutLabelForCommand(keybindings, "bot.toggle");
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  const joined = useBotPaneJoined();
  const label = joined
    ? shortcut
      ? gt`Close bot (${{ shortcut }})`
      : gt`Close bot`
    : shortcut
      ? gt`Open bot (${{ shortcut }})`
      : gt`Open bot`;
  return (
    <div
      data-bot-pane-joined={joined || undefined}
      className={cn(
        "relative mb-1 flex items-center pointer-coarse:mb-4 md:-mt-(--sidebar-content-inset) md:h-(--bot-tab-height)",
        joined &&
          "[--join-width:calc(var(--sidebar-content-inset)_+_1px)] -mr-(--join-width) rounded-l-xl bg-background pr-(--join-width) shadow-sm ring-1 ring-border surface-grain",
      )}
    >
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            variant="pane"
            isActive={joined}
            aria-label={label}
            aria-expanded={paneOpen}
            onClick={() => {
              if (joined) {
                closeBotPane();
                return;
              }
              if (isMobile) setOpenMobile(false);
              openBotPane(router);
            }}
          />
        }
        label={
          <span className="flex flex-col items-center gap-1">
            {label}
            <BotBandState threadRef={threadRef} />
          </span>
        }
        side="bottom"
      >
        <BotIcon aria-hidden className="mx-auto" />
      </SharedTooltipTrigger>
    </div>
  );
}

function BotBandState({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const messages = useMessages();
  const shell = useQuietThreadShell(threadRef);
  if (shell === null) return null;
  const status = resolveThreadListStatus(shell);
  if (status === "ready") return null;
  if (status === "working" || status === "preparing") {
    return (
      <BotBandActivity threadRef={threadRef} startedAt={resolveThreadWorkingStartedAt(shell)} />
    );
  }
  const pill = resolveThreadStatusPill({ thread: shell });
  if (pill === null) return null;
  return (
    <span className={cn("flex items-center gap-1.5", pill.colorClass)}>
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", pill.dotClass)} />
      {messages(pill.label)}
    </span>
  );
}

/** Mounted only while the bot works, so an idle band never opens the thread's detail stream. */
function BotBandActivity({
  threadRef,
  startedAt,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly startedAt: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const turnItems = useTimelineVisibleTurnItems(threadRef);
  const queued = useAtomValue(environmentThreadDetails.queuedCountAtom(threadRef));
  const workspaceRoot = useAtomValue(botWorkspaceRootAtom(threadRef.environmentId));
  const step = currentStep(
    deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: turnItems.slice(-ACTIVITY_TURN_ITEM_TAIL),
      optimisticMessages: [],
    }),
    workspaceRoot ?? undefined,
    messages,
  );
  return (
    <span className="flex max-w-full items-center gap-1.5 font-normal text-muted-foreground">
      <span className={cn("min-w-0 flex-1 truncate", step?.command && "font-mono")}>
        {step?.command ?? step?.label ?? gt`Working`}
      </span>
      {queued > 0 ? <span className="shrink-0">{gt`${{ count: queued }} queued`}</span> : null}
      <span className="shrink-0">
        <WorkingDuration environmentId={threadRef.environmentId} startedAt={startedAt} />
      </span>
    </span>
  );
}

function currentStep(
  entries: ReadonlyArray<TimelineEntry>,
  workspaceRoot: string | undefined,
  resolve: MessageResolver,
): { readonly label: string; readonly command: string | null } | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (timelineEntryStartsResponse(entry) || entry.kind === "message") return null;
    if (entry.kind !== "work") continue;
    const work = entry.entry;
    if (work.tone !== "tool" && work.itemType !== "reasoning") continue;
    const command = work.command?.trim();
    return {
      label: liveWorkEntryLabel(work, workspaceRoot, true, resolve).replace(/\s+/g, " ").trim(),
      command: command ? commandDisplayText(command).replace(/\s+/g, " ") : null,
    };
  }
  return null;
}
