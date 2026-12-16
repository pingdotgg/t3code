import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import { resolveThreadWorkingStartedAt } from "@t3tools/client-runtime/state/models";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { BotIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

import { closeBotPane, openBotPane, useBotPaneStore } from "../../botPane";
import { shortcutLabelForCommand } from "../../keybindings";
import { cn } from "../../lib/utils";
import { botTargetAtom } from "../../state/bot";
import {
  useAssistantMessageText,
  useQuietThreadShell,
  useTimelineVisibleTurnItems,
} from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { environmentThreadDetails } from "../../state/threads";
import { resolveThreadStatusPill } from "../Sidebar.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, useSidebar } from "../ui/sidebar";
import {
  findLatestActiveAssistantItemId,
  resolveBotAgentText,
  resolveBotCapsuleTone,
  type BotCapsuleTone,
} from "./SidebarBotBand.logic";
import { WorkingDuration } from "./SidebarThreadRow";

// The bot's conversation never ends, so only the tail is read; the active turn is always there.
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
  const messages = useMessages();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const paneOpen = useBotPaneStore((store) => store.open);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcut = shortcutLabelForCommand(keybindings, "bot.toggle");
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  const shell = useQuietThreadShell(threadRef);
  const joined = useBotPaneJoined();
  const label = joined
    ? shortcut
      ? gt`Close bot (${{ shortcut }})`
      : gt`Close bot`
    : shortcut
      ? gt`Open bot (${{ shortcut }})`
      : gt`Open bot`;

  const onPress = () => {
    if (joined) {
      closeBotPane();
      return;
    }
    if (isMobile) setOpenMobile(false);
    openBotPane(router);
  };

  const status = shell === null ? "ready" : resolveThreadListStatus(shell);
  if (shell !== null && (status === "working" || status === "preparing")) {
    return (
      <WorkingBotBand
        threadRef={threadRef}
        status={status}
        startedAt={resolveThreadWorkingStartedAt(shell)}
        joined={joined}
        paneOpen={paneOpen}
        label={label}
        onPress={onPress}
      />
    );
  }

  const pill = shell === null ? null : resolveThreadStatusPill({ thread: shell });
  if (pill !== null) {
    const pillLabel = messages(pill.label);
    const tone = resolveBotCapsuleTone({ status, dotClass: pill.dotClass });
    return (
      <BotBandShell
        joined={joined}
        paneOpen={paneOpen}
        label={label}
        tooltipDetail={
          <span className={cn("flex items-center gap-1.5", pill.colorClass)}>
            <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", pill.dotClass)} />
            {pillLabel}
          </span>
        }
        onPress={onPress}
      >
        <BotStatusCapsule
          state={status}
          tone={tone}
          dotClass={pill.dotClass}
          text={pillLabel}
          textClassName={cn("font-medium", pill.colorClass)}
        />
      </BotBandShell>
    );
  }

  return (
    <BotBandShell joined={joined} paneOpen={paneOpen} label={label} onPress={onPress}>
      <BotIcon aria-hidden className="mx-auto" />
    </BotBandShell>
  );
}

/** Mounted only while the bot works, so an idle band never opens the thread's detail stream. */
function WorkingBotBand({
  threadRef,
  status,
  startedAt,
  joined,
  paneOpen,
  label,
  onPress,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: Extract<ThreadListStatus, "working" | "preparing">;
  readonly startedAt: string | null;
  readonly joined: boolean;
  readonly paneOpen: boolean;
  readonly label: string;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const turnItems = useTimelineVisibleTurnItems(threadRef);
  const tail = turnItems.slice(-ACTIVITY_TURN_ITEM_TAIL);
  const latestAssistantItemId = findLatestActiveAssistantItemId(tail);
  const liveAssistantText = useAssistantMessageText(threadRef, latestAssistantItemId);
  const queued = useAtomValue(environmentThreadDetails.queuedCountAtom(threadRef));
  const { text, hasReasoning } = resolveBotAgentText(
    tail,
    latestAssistantItemId,
    liveAssistantText,
  );
  const fallbackText = hasReasoning
    ? gt({ context: "status of an agent reasoning" })`Thinking`
    : status === "preparing"
      ? gt`Connecting`
      : gt`Working`;
  const displayText = text ?? fallbackText;
  const tone = resolveBotCapsuleTone({ status, dotClass: "bg-info" });

  return (
    <BotBandShell
      joined={joined}
      paneOpen={paneOpen}
      label={label}
      tooltipDetail={
        <span className="flex max-w-64 flex-col items-center gap-0.5 text-center font-normal text-muted-foreground">
          <span className="line-clamp-3 break-words text-foreground">{displayText}</span>
          <span className="flex items-center gap-1.5 text-2xs">
            {queued > 0 ? <span>{gt`${{ count: queued }} queued`}</span> : null}
            <WorkingDuration environmentId={threadRef.environmentId} startedAt={startedAt} />
          </span>
        </span>
      }
      onPress={onPress}
    >
      <BotStatusCapsule
        state={status}
        tone={tone}
        dotClass="bg-info"
        text={displayText}
        textClassName={text === null ? "text-muted-foreground" : "text-foreground"}
        queued={queued}
        duration={<WorkingDuration environmentId={threadRef.environmentId} startedAt={startedAt} />}
      />
    </BotBandShell>
  );
}

function BotBandShell({
  joined,
  paneOpen,
  label,
  tooltipDetail,
  onPress,
  children,
}: {
  readonly joined: boolean;
  readonly paneOpen: boolean;
  readonly label: string;
  readonly tooltipDetail?: ReactNode;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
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
            onClick={onPress}
          />
        }
        label={
          <span className="flex flex-col items-center gap-1">
            {label}
            {tooltipDetail}
          </span>
        }
        side="bottom"
      >
        {children}
      </SharedTooltipTrigger>
    </div>
  );
}

function BotStatusCapsule({
  state,
  tone,
  dotClass,
  text,
  textClassName,
  queued = 0,
  duration,
}: {
  readonly state: ThreadListStatus;
  readonly tone: BotCapsuleTone;
  readonly dotClass: string;
  readonly text: string;
  readonly textClassName?: string;
  readonly queued?: number;
  readonly duration?: ReactNode;
}) {
  return (
    <span
      data-bot-capsule={state}
      className={cn(
        "relative mx-auto inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-full bg-card px-2.5 text-xs font-normal text-foreground shadow-xs ring-1 ring-inset motion-safe:animate-step-in",
        tone.ringClass,
      )}
    >
      {tone.auraClass !== null ? (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 rounded-full ring-1 ring-inset motion-safe:animate-status-pulse",
            tone.auraClass,
          )}
        />
      ) : null}
      <span
        aria-hidden
        className="relative inline-flex size-1.5 shrink-0 items-center justify-center"
      >
        {tone.pingClass !== null ? (
          <span
            className={cn(
              "absolute inline-flex size-full rounded-full motion-safe:animate-status-ping",
              tone.pingClass,
            )}
          />
        ) : null}
        <span className={cn("relative inline-flex size-1.5 rounded-full", dotClass)} />
      </span>
      <BotIcon aria-hidden className="size-3.5 shrink-0 text-foreground" />
      <span className={cn("min-w-0 flex-1 truncate", textClassName)}>{text}</span>
      {queued > 0 ? (
        <span className="shrink-0 rounded-full bg-info/15 px-1.5 py-0.5 text-2xs leading-none font-semibold tabular-nums text-info-foreground">
          +{queued}
        </span>
      ) : null}
      {duration ? (
        <span className="shrink-0 text-2xs text-muted-foreground">{duration}</span>
      ) : null}
    </span>
  );
}
