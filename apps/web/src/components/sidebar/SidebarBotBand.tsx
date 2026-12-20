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
import { memo, useId, type ReactNode } from "react";

import { closeBotPane, openBotPane, useBotPaneStore } from "../../botPane";
import { shortcutLabelForCommand } from "../../keybindings";
import { observeResize } from "../../lib/observeResize";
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

/** Beside the open pane the capsule bridges to it and closes it. The mobile sheet only opens it. */
function useBotPaneJoined() {
  const { isMobile, state } = useSidebar();
  const paneOpen = useBotPaneStore((store) => store.open);
  return paneOpen && !isMobile && state === "expanded";
}

/** The joined pane's left edge, drawn over the sidebar's border in the bridge's line color. */
export function SidebarBotPaneEdge() {
  const joined = useBotPaneJoined();
  return (
    <div
      aria-hidden
      data-slot="sidebar-bot-pane-edge"
      data-open={joined || undefined}
      className="peer/bot-pane-edge"
    />
  );
}

/** The blob under the capsule takes its width, which follows the capsule's live text. */
function trackCapsuleWidth(capsule: HTMLSpanElement | null) {
  const band = capsule?.closest<HTMLElement>("[data-bot-band]");
  if (!capsule || !band) return;
  return observeResize(capsule, ([entry]) => {
    const width = entry?.borderBoxSize[0]?.inlineSize;
    if (width !== undefined) band.style.setProperty("--bot-pill-width", `${width}px`);
  });
}

/** A liquid neck from the capsule to the joined pane; the filter merges blob, neck, and pane edge. */
function BotPaneBridge({ open }: { readonly open: boolean }) {
  const filterId = `bot-bridge-${useId().replace(/[^\w-]/g, "")}`;
  return (
    <>
      <svg
        aria-hidden
        data-slot="bot-pane-bridge-filter"
        className="pointer-events-none absolute size-0"
      >
        <filter
          id={filterId}
          x="-5%"
          y="-20%"
          width="110%"
          height="150%"
          colorInterpolationFilters="sRGB"
        >
          <feGaussianBlur in="SourceAlpha" stdDeviation="5" />
          <feColorMatrix
            type="matrix"
            values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 24 -11.5"
            result="shape"
          />
          <feMorphology in="shape" operator="dilate" radius="1" result="outline" />
          <feFlood data-part="line" />
          <feComposite in2="outline" operator="in" result="line" />
          <feFlood data-part="fill" />
          <feComposite in2="shape" operator="in" />
          <feMerge>
            <feMergeNode in="line" />
            <feMergeNode />
          </feMerge>
        </filter>
      </svg>
      <span
        aria-hidden
        data-slot="bot-pane-bridge"
        data-open={open || undefined}
        className="max-md:hidden"
        style={{ filter: `url("#${filterId}")` }}
      >
        <span data-part="blob" />
        <span data-part="neck" />
        <span data-part="edge" />
      </span>
    </>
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
    const tone = resolveBotCapsuleTone({ state: status, dotClass: pill.dotClass });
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
          joined={joined}
          tone={tone}
          dotClass={pill.dotClass}
          text={pillLabel}
          textClassName={cn("font-medium", pill.colorClass)}
        />
      </BotBandShell>
    );
  }

  const idleTone = resolveBotCapsuleTone({ state: "idle" });
  return (
    <BotBandShell joined={joined} paneOpen={paneOpen} label={label} onPress={onPress}>
      <BotStatusCapsule
        state="idle"
        joined={joined}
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
  const tone = resolveBotCapsuleTone({ state: status, dotClass });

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
        joined={joined}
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
      data-bot-band=""
      data-bot-pane-joined={joined || undefined}
      className="@container relative mb-1 flex items-center pointer-coarse:mb-4 md:-mt-(--sidebar-content-inset) md:h-(--bot-tab-height)"
    >
      <BotPaneBridge open={joined} />
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            variant="pane"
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
  joined,
  tone,
  dotClass,
  iconClassName,
  text,
  textClassName,
  trailing,
}: {
  readonly state: BotCapsuleState;
  readonly joined: boolean;
  readonly tone: BotCapsuleTone;
  readonly dotClass: string;
  readonly iconClassName?: string;
  readonly text: string;
  readonly textClassName?: string;
  readonly trailing?: ReactNode;
}) {
  // SidebarMenuButton truncates its last span, which would clip the surface's outer shadow.
  return (
    <span
      ref={trackCapsuleWidth}
      data-bot-capsule={state}
      className={cn(
        "relative mx-auto inline-flex h-(--bot-capsule-height) max-w-full min-w-0 items-center gap-1.5 overflow-visible! rounded-full text-xs font-normal text-foreground transform-gpu transition-[transform,color]",
        state === "idle" ? "px-3" : "px-2.5",
        CAPSULE_MOTION,
        !joined &&
          "group-hover/bot-band:-translate-y-px group-hover/bot-band:scale-[1.02] group-active/bot-band:translate-y-0 group-active/bot-band:scale-[0.98] group-active/bot-band:duration-100",
      )}
    >
      <span
        aria-hidden
        data-part="surface"
        className={cn(
          "pointer-events-none absolute inset-0 rounded-full shadow-xs ring-1 ring-inset group-hover/bot-band:shadow-sm",
          tone.surfaceClass,
          tone.ringClass,
          tone.hoverRingClass,
        )}
      />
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
