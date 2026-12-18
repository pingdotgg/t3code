import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  BOT_ACTIVITY_TURN_ITEM_TAIL,
  findLatestActiveBotAssistantItemId,
  resolveBotAgentText,
  type BotTarget,
} from "@t3tools/client-runtime/state/bot";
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
import { botEmotionDotClass } from "../chat/BotEmotionDot";
import { resolveThreadStatusPill } from "../Sidebar.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, useSidebar } from "../ui/sidebar";
import {
  resolveBotCapsuleTone,
  type BotCapsuleState,
  type BotCapsuleTone,
} from "./SidebarBotBand.logic";
import { WorkingDuration } from "./SidebarThreadRow";

const CAPSULE_MOTION = "duration-200 ease-out motion-reduce:transition-none";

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

/** The joined pane's left border, concave corner, and shadow cast onto the sidebar. */
export function SidebarBotPaneShade() {
  if (!useBotPaneJoined()) return null;
  return (
    <div
      aria-hidden
      data-slot="sidebar-bot-pane-shade"
      className="pointer-events-none absolute top-[calc(var(--workspace-topbar-height)+var(--bot-tab-height))] -right-px bottom-0 z-[2] w-12 overflow-hidden"
    >
      {/* Mirrors the sheet edge so its shadow and border paint onto the sidebar without crossing the joined tab. */}
      <div className="absolute -top-(--bot-tab-height) left-[calc(100%-1px)] bottom-4 w-16 rounded-bl-xl border-l border-border bg-background shadow-bot-pane" />
      <div className="absolute top-0 right-0 size-(--radius-xl) bg-bot-pane-corner" />
    </div>
  );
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
    const tone = resolveBotCapsuleTone({ state: status, dotClass: pill.dotClass, joined });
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

  const idleTone = resolveBotCapsuleTone({ state: "idle", joined });
  return (
    <BotBandShell joined={joined} paneOpen={paneOpen} label={label} onPress={onPress}>
      <BotStatusCapsule
        state="idle"
        tone={idleTone}
        dotClass={
          joined
            ? "bg-foreground/70 group-hover/bot-band:bg-foreground"
            : "bg-muted-foreground/45 group-hover/bot-band:bg-foreground/80"
        }
        iconClassName={
          joined ? "text-foreground" : "text-muted-foreground group-hover/bot-band:text-foreground"
        }
        text={gt({ context: "name of the one ongoing assistant conversation" })`Bot`}
        textClassName={
          joined
            ? "font-medium text-foreground"
            : "font-medium text-muted-foreground group-hover/bot-band:text-foreground"
        }
        trailing={
          shortcut ? (
            <kbd
              className={cn(
                "relative shrink-0 rounded-full bg-muted/70 px-1.5 py-0.5 font-sans text-2xs leading-none font-medium text-muted-foreground/85 transition-[background-color,color,opacity] group-hover/bot-band:bg-muted group-hover/bot-band:text-foreground",
                CAPSULE_MOTION,
              )}
            >
              {shortcut}
            </kbd>
          ) : null
        }
      />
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
  const tail = turnItems.slice(-BOT_ACTIVITY_TURN_ITEM_TAIL);
  const latestAssistantItemId = findLatestActiveBotAssistantItemId(tail);
  const liveAssistantText = useAssistantMessageText(threadRef, latestAssistantItemId);
  const queued = useAtomValue(environmentThreadDetails.queuedCountAtom(threadRef));
  const { text, hasReasoning, emotion } = resolveBotAgentText(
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
  const dotClass = emotion === null ? "bg-info" : botEmotionDotClass(emotion);
  const tone = resolveBotCapsuleTone({ state: status, dotClass, joined });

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
        dotClass={dotClass}
        text={displayText}
        textClassName={text === null ? "text-muted-foreground" : "text-foreground"}
        trailing={
          <>
            {queued > 0 ? (
              <span className="relative shrink-0 rounded-full bg-info/15 px-1.5 py-0.5 text-2xs leading-none font-semibold tabular-nums text-info-foreground">
                +{queued}
              </span>
            ) : null}
            {startedAt !== null ? (
              <span className="relative shrink-0 text-2xs text-muted-foreground">
                <WorkingDuration environmentId={threadRef.environmentId} startedAt={startedAt} />
              </span>
            ) : null}
          </>
        }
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
          "[--join-width:calc(var(--sidebar-content-inset)_+_1px)] -mr-(--join-width) rounded-l-xl bg-background pr-(--join-width) shadow-bot-pane-tab ring-1 ring-border surface-grain",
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
  iconClassName,
  text,
  textClassName,
  trailing,
}: {
  readonly state: BotCapsuleState;
  readonly tone: BotCapsuleTone;
  readonly dotClass: string;
  readonly iconClassName?: string;
  readonly text: string;
  readonly textClassName?: string;
  readonly trailing?: ReactNode;
}) {
  return (
    <span
      data-bot-capsule={state}
      className={cn(
        "relative mx-auto inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-full text-xs font-normal text-foreground shadow-xs ring-1 ring-inset transform-gpu transition-[transform,background-color,color,box-shadow]",
        state === "idle" ? "px-3" : "px-2.5",
        CAPSULE_MOTION,
        "group-hover/bot-band:-translate-y-px group-hover/bot-band:scale-[1.02] group-hover/bot-band:shadow-sm group-active/bot-band:translate-y-0 group-active/bot-band:scale-[0.98] group-active/bot-band:duration-100",
        tone.surfaceClass,
        tone.ringClass,
        tone.hoverRingClass,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-0 rounded-full opacity-0 transition-opacity group-hover/bot-band:opacity-100",
          CAPSULE_MOTION,
          tone.hoverTintClass,
        )}
      />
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
        <span
          className={cn(
            "relative inline-flex size-1.5 rounded-full transition-[background-color,transform] group-hover/bot-band:scale-110",
            CAPSULE_MOTION,
            dotClass,
          )}
        />
      </span>
      <BotIcon
        aria-hidden
        className={cn(
          "relative size-3.5 shrink-0 transition-[color,transform] group-hover/bot-band:scale-105",
          CAPSULE_MOTION,
          iconClassName ?? "text-foreground",
        )}
      />
      <span
        className={cn(
          "relative min-w-0 flex-1 truncate transition-colors",
          CAPSULE_MOTION,
          textClassName,
        )}
      >
        {text}
      </span>
      {trailing}
    </span>
  );
}
