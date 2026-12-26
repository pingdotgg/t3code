import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SwarmTeam } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  ForumEntry,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ProviderDriverKind as ProviderDriverKindType,
  isProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { T, useGT, Var } from "gt-react";
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  ArrowLeftRightIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  CompassIcon,
  CornerUpLeftIcon,
  CrownIcon,
  GavelIcon,
  HourglassIcon,
  Loader2Icon,
  PinIcon,
  RotateCcwIcon,
  SendIcon,
  SquareIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import type { ProviderInstanceEntry } from "~/providerInstances";
import { formatShortTimestamp } from "~/timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  buildForumMessagePresentation,
  buildForumParticipants,
  formatElapsedCompact,
  isForumMessage,
  isParticipantActivelyWorking,
  isReplyableForumKind,
  resolveForumParticipantStatuses,
  resolveForumRoomId,
  resolveForumRoomPhase,
  resolveForumRoundMessages,
  type ForumMessage,
  type ForumParticipant,
  type ForumParticipantState,
  type ForumParticipantStatus,
} from "./forumRoomModel";
import { getDisplayModelName } from "./providerIconUtils";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

export interface ForumRoomProps {
  readonly roomId?: ThreadId | undefined;
  readonly peerShells?: readonly OrchestrationV2ThreadShell[] | undefined;
  readonly messages: readonly OrchestrationV2ConversationMessage[];
  readonly providers: readonly ProviderInstanceEntry[];
  readonly canOperate: boolean;
  readonly onPost: (text: string, replyTo?: number) => Promise<void>;
  readonly onStop: () => Promise<void>;
  readonly onParent?: ((id: ThreadId) => void) | undefined;
  readonly embedded?: boolean | undefined;
}

export interface InlineAllHandsPanelProps {
  readonly roomId?: ThreadId | undefined;
  readonly peerShells?: readonly OrchestrationV2ThreadShell[] | undefined;
  readonly messages: readonly OrchestrationV2ConversationMessage[];
  readonly providers: readonly ProviderInstanceEntry[];
  readonly canOperate: boolean;
  readonly defaultExpanded?: boolean | undefined;
  readonly onPost: (text: string, replyTo?: number) => Promise<void>;
  readonly onStop: () => Promise<void>;
}

type ModelPresentation = {
  readonly label: string;
  readonly identity: string;
  readonly effortLabel: string | null;
  readonly driverKind: ProviderDriverKindType | null;
  readonly providerDisplayName: string;
  readonly accentColor: string | undefined;
  readonly acpRegistryAgentId: string | undefined;
  readonly acpRegistryIconUrl: string | undefined;
};

type AccentPalette = {
  readonly text: string;
  readonly borderLeft: string;
  readonly avatarRing: string;
  readonly avatarBg: string;
  readonly dot: string;
};

const PARTICIPANT_ACCENTS: readonly AccentPalette[] = [
  {
    text: "text-sky-700 dark:text-sky-400",
    borderLeft: "border-l-sky-500",
    avatarRing: "ring-sky-500/35",
    avatarBg: "bg-sky-500/12",
    dot: "bg-sky-500",
  },
  {
    text: "text-emerald-700 dark:text-emerald-400",
    borderLeft: "border-l-emerald-500",
    avatarRing: "ring-emerald-500/35",
    avatarBg: "bg-emerald-500/12",
    dot: "bg-emerald-500",
  },
  {
    text: "text-amber-700 dark:text-amber-400",
    borderLeft: "border-l-amber-500",
    avatarRing: "ring-amber-500/40",
    avatarBg: "bg-amber-500/12",
    dot: "bg-amber-500",
  },
  {
    text: "text-violet-700 dark:text-violet-400",
    borderLeft: "border-l-violet-500",
    avatarRing: "ring-violet-500/35",
    avatarBg: "bg-violet-500/12",
    dot: "bg-violet-500",
  },
  {
    text: "text-rose-700 dark:text-rose-400",
    borderLeft: "border-l-rose-500",
    avatarRing: "ring-rose-500/35",
    avatarBg: "bg-rose-500/12",
    dot: "bg-rose-500",
  },
  {
    text: "text-cyan-700 dark:text-cyan-400",
    borderLeft: "border-l-cyan-500",
    avatarRing: "ring-cyan-500/35",
    avatarBg: "bg-cyan-500/12",
    dot: "bg-cyan-500",
  },
  {
    text: "text-orange-700 dark:text-orange-400",
    borderLeft: "border-l-orange-500",
    avatarRing: "ring-orange-500/35",
    avatarBg: "bg-orange-500/12",
    dot: "bg-orange-500",
  },
  {
    text: "text-pink-700 dark:text-pink-400",
    borderLeft: "border-l-pink-500",
    avatarRing: "ring-pink-500/35",
    avatarBg: "bg-pink-500/12",
    dot: "bg-pink-500",
  },
];

const HUMAN_ACCENT: AccentPalette = {
  text: "text-primary",
  borderLeft: "border-l-primary",
  avatarRing: "ring-primary/35",
  avatarBg: "bg-primary/14",
  dot: "bg-primary",
};

function accentFor(index: number): AccentPalette {
  if (index < 0) return HUMAN_ACCENT;
  return PARTICIPANT_ACCENTS[index % PARTICIPANT_ACCENTS.length]!;
}

const EFFORT_OPTION_IDS = new Set([
  "effort",
  "thinking",
  "reasoning",
  "reasoning_effort",
  "thought_level",
]);

function useElapsedTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps a 1s interval timer synced while at least one participant is active
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

function formatEffortOption(selection: ModelSelection): string | null {
  const options = selection.options;
  if (!options || options.length === 0) return null;
  const preferred = options.find((option) => EFFORT_OPTION_IDS.has(option.id.toLowerCase()));
  if (!preferred) return null;
  const value = String(preferred.value).trim();
  return value.length > 0 ? value : null;
}

function formatModelSlugFallback(model: string): string {
  const trimmed = model.trim();
  const tail = trimmed.includes("/") ? (trimmed.split("/").pop() ?? trimmed) : trimmed;
  return tail || trimmed;
}

function inferFallbackDriverKind(instanceId: string): ProviderDriverKindType | null {
  const raw = instanceId.split(":")[0]?.trim() || instanceId;
  return isProviderDriverKind(raw) ? raw : null;
}

function ParticipantProviderIcon(props: {
  readonly presentation: ModelPresentation;
  readonly className?: string | undefined;
}) {
  const { presentation, className } = props;
  if (presentation.driverKind === null) {
    return (
      <span
        aria-hidden
        className={cn(
          "inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm bg-muted text-4xs font-semibold leading-none text-foreground",
          className,
        )}
      >
        {authorInitial(presentation.providerDisplayName)}
      </span>
    );
  }
  return (
    <ProviderInstanceIcon
      driverKind={presentation.driverKind}
      displayName={presentation.providerDisplayName}
      accentColor={presentation.accentColor}
      acpRegistryAgentId={presentation.acpRegistryAgentId}
      acpRegistryIconUrl={presentation.acpRegistryIconUrl}
      size="compact"
      className="z-auto"
      iconClassName={className ?? "size-3.5"}
    />
  );
}

function resolveModelPresentation(
  selection: ModelSelection,
  entriesById: ReadonlyMap<string, ProviderInstanceEntry>,
): ModelPresentation {
  const entry = entriesById.get(selection.instanceId);
  const option = entry?.models.find(
    (candidate) =>
      candidate.slug === selection.model || candidate.aliases?.includes(selection.model) === true,
  );
  const label = option
    ? getDisplayModelName(option, { preferShortName: true })
    : formatModelSlugFallback(selection.model);
  return {
    label,
    identity: `${selection.instanceId}/${selection.model}`,
    effortLabel: formatEffortOption(selection),
    driverKind: entry?.driverKind ?? inferFallbackDriverKind(selection.instanceId),
    providerDisplayName: entry?.displayName ?? selection.instanceId,
    accentColor: entry?.accentColor,
    acpRegistryAgentId: entry?.acpRegistryAgentId,
    acpRegistryIconUrl: entry?.acpRegistryIconUrl,
  };
}

function authorInitial(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "?";
  const match = trimmed.match(/[A-Za-z0-9]/);
  return (match?.[0] ?? trimmed[0] ?? "?").toUpperCase();
}

function TypingDots(props: { readonly className?: string | undefined }) {
  return (
    <span aria-hidden className={cn("inline-flex items-center gap-0.5", props.className)}>
      <span
        className="size-1 rounded-full bg-current animate-pulse motion-reduce:animate-none"
        style={{ animationDelay: "0ms" }}
      />
      <span
        className="size-1 rounded-full bg-current animate-pulse motion-reduce:animate-none"
        style={{ animationDelay: "180ms" }}
      />
      <span
        className="size-1 rounded-full bg-current animate-pulse motion-reduce:animate-none"
        style={{ animationDelay: "360ms" }}
      />
    </span>
  );
}

function ParticipantAvatar(props: {
  readonly accentIndex: number;
  readonly isDecision?: boolean | undefined;
  readonly presentation: ModelPresentation | null;
  readonly liveState?: ForumParticipantState | undefined;
  readonly size?: "sm" | "md" | undefined;
}) {
  const { accentIndex, isDecision, presentation, liveState, size = "md" } = props;
  const accent = accentFor(accentIndex);
  const dim = size === "sm" ? "size-5" : "size-8";
  const iconDim = size === "sm" ? "size-3" : "size-4";
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center rounded-full ring-1",
        dim,
        accent.avatarBg,
        accent.avatarRing,
      )}
    >
      {isDecision ? (
        <CompassIcon className={cn(iconDim, accent.text)} />
      ) : presentation ? (
        <ParticipantProviderIcon presentation={presentation} className={iconDim} />
      ) : (
        <span className={cn("text-2xs font-semibold", accent.text)}>?</span>
      )}
      {liveState && size === "md" ? (
        <span
          className={cn(
            "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-background",
            liveState === "typing" || liveState === "evaluating" || liveState === "starting"
              ? "bg-success animate-pulse motion-reduce:animate-none"
              : liveState === "waiting" || liveState === "queued"
                ? "bg-info"
                : liveState === "failed"
                  ? "bg-warning"
                  : "hidden",
          )}
        />
      ) : null}
    </span>
  );
}

function stateLabel(
  state: ForumParticipantState,
  gt: ReturnType<typeof useGT>,
  hasOutput: boolean,
): string {
  switch (state) {
    case "typing":
      return hasOutput ? gt`Typing` : gt`Thinking`;
    case "starting":
      return gt`Starting`;
    case "waiting":
      return gt`Waiting`;
    case "queued":
      return gt`Queued`;
    case "evaluating":
      return gt`Evaluating`;
    case "posted":
      return gt`Posted`;
    case "failed":
      return gt`Failed`;
    case "stopped":
      return gt`Stopped`;
    case "idle":
      return gt`Idle`;
  }
}

function StateGlyph(props: { readonly state: ForumParticipantState }) {
  switch (props.state) {
    case "typing":
    case "evaluating":
      return <TypingDots className="text-success" />;
    case "starting":
      return (
        <Loader2Icon
          aria-hidden
          className="size-3 shrink-0 animate-spin text-info motion-reduce:animate-none"
        />
      );
    case "waiting":
      return <HourglassIcon aria-hidden className="size-3 shrink-0 text-info" />;
    case "queued":
      return <ClockIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />;
    case "posted":
      return <CheckIcon aria-hidden className="size-3 shrink-0 text-success" />;
    case "failed":
      return <AlertCircleIcon aria-hidden className="size-3 shrink-0 text-warning" />;
    case "stopped":
      return <SquareIcon aria-hidden className="size-2.5 shrink-0 text-muted-foreground" />;
    case "idle":
      return <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-muted-foreground/45" />;
  }
}

function ModelToken(props: {
  readonly presentation: ModelPresentation;
  readonly roleText?: string | undefined;
  readonly roleBadge?: "chair" | "evaluator" | undefined;
  readonly comma?: boolean | undefined;
}) {
  const gt = useGT();
  const { presentation, roleText, roleBadge, comma } = props;
  const tooltipDetails = [
    roleText ??
      (roleBadge === "chair"
        ? gt({ context: "All Hands participant role" })`Chair`
        : roleBadge === "evaluator"
          ? gt({ context: "All Hands participant role" })`Evaluator`
          : gt({ context: "All Hands participant role" })`Member`),
    presentation.identity,
    presentation.effortLabel ? gt`effort: ${{ effort: presentation.effortLabel }}` : null,
  ].filter((item): item is string => item !== null && item.length > 0);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            className="inline-flex max-w-full items-center gap-1 rounded-sm align-middle focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ParticipantProviderIcon presentation={presentation} />
            <span className="truncate font-medium text-foreground">{presentation.label}</span>
            {roleBadge === "chair" ? (
              <Badge size="sm" variant="outline">
                <T>Chair</T>
              </Badge>
            ) : roleBadge === "evaluator" ? (
              <Badge size="sm" variant="info">
                <T>Evaluator</T>
              </Badge>
            ) : roleText ? (
              <span className="text-2xs text-muted-foreground">{roleText}</span>
            ) : null}
            {comma ? (
              <span aria-hidden className="text-muted-foreground">
                ,
              </span>
            ) : null}
          </span>
        }
      />
      <TooltipPopup>
        <div className="flex flex-col gap-0.5 text-xs">
          {tooltipDetails.map((detail, index) => (
            <span
              key={detail}
              className={index === 0 ? "font-medium" : "font-mono text-2xs text-muted-foreground"}
            >
              {detail}
            </span>
          ))}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

function DecisionEvaluatorToken() {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            className="inline-flex items-center gap-1 rounded-sm align-middle focus-visible:outline-2 focus-visible:outline-ring"
          >
            <CompassIcon aria-hidden className="size-3.5 shrink-0 text-info" />
            <span className="font-medium text-foreground">{gt`Gemini Decision 2`}</span>
            <Badge size="sm" variant="info">
              <T>Evaluator</T>
            </Badge>
          </span>
        }
      />
      <TooltipPopup>
        <div className="flex flex-col gap-0.5 text-xs">
          <span className="font-medium">
            {gt({ context: "All Hands participant role" })`Evaluator`}
          </span>
          <span className="text-2xs text-muted-foreground">
            {gt`Advisory only. Receives anonymous counts, not the transcript.`}
          </span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

function ContextHandoffSeparator(props: {
  readonly roster: SwarmTeam;
  readonly entriesById: ReadonlyMap<string, ProviderInstanceEntry>;
}) {
  const gt = useGT();
  const { roster, entriesById } = props;
  const forumConfig = roster.forum;
  if (!forumConfig) return null;

  const memberItems = roster.helpers.flatMap((helper) =>
    helper.target
      ? [
          {
            key: helper.id,
            role: helper.role,
            presentation: resolveModelPresentation(helper.target, entriesById),
          },
        ]
      : [],
  );
  const chairPresentation = resolveModelPresentation(forumConfig.chair, entriesById);
  const evaluatorPresentation =
    forumConfig.evaluator === "decision"
      ? null
      : resolveModelPresentation(forumConfig.evaluator, entriesById);

  return (
    <div
      className="my-3 flex items-center gap-3"
      data-slot="all-hands-handoff"
      aria-label={gt`Context handoff`}
    >
      <span aria-hidden className="h-px min-w-3 flex-1 bg-border/70" />
      <div className="flex min-w-0 max-w-xl flex-col items-center gap-1 text-center">
        <div className="inline-flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
          <ArrowLeftRightIcon aria-hidden className="size-3 shrink-0" />
          <span>
            <T>Context handoff</T>
          </span>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-2xs leading-relaxed">
          {memberItems.map((item) => (
            <ModelToken
              key={item.key}
              presentation={item.presentation}
              roleText={item.role}
              comma
            />
          ))}
          {evaluatorPresentation ? (
            <ModelToken presentation={evaluatorPresentation} roleBadge="evaluator" />
          ) : (
            <DecisionEvaluatorToken />
          )}
          <ArrowRightIcon aria-hidden className="mx-0.5 size-3 shrink-0 text-muted-foreground" />
          <ModelToken presentation={chairPresentation} roleBadge="chair" />
        </div>
      </div>
      <span aria-hidden className="h-px min-w-3 flex-1 bg-border/70" />
    </div>
  );
}

function ParticipantStatusStrip(props: {
  readonly statuses: readonly ForumParticipantStatus[];
  readonly entriesById: ReadonlyMap<string, ProviderInstanceEntry>;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const { statuses, entriesById, nowMs } = props;
  if (statuses.length === 0) return null;

  return (
    <div
      data-slot="all-hands-participant-strip"
      aria-label={gt`Participant status`}
      className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 bg-muted/20 px-4 py-1.5"
    >
      {statuses.map(({ participant, state, postCount, startedAtMs, hasOutput, error }) => {
        const accent = accentFor(participant.accentIndex);
        const presentation = participant.target
          ? resolveModelPresentation(participant.target, entriesById)
          : null;
        const active = isParticipantActivelyWorking(state);
        const elapsed =
          (active || state === "queued") && startedAtMs !== null
            ? formatElapsedCompact(nowMs - startedAtMs)
            : null;
        const label = stateLabel(state, gt, hasOutput);
        const displayName = participant.isDecision ? gt`Decision 2` : participant.roleLabel;
        const tooltipLines = [
          `${participant.serverName} · ${label}${elapsed ? ` (${elapsed})` : ""}`,
          presentation
            ? `${presentation.identity}${presentation.effortLabel ? ` · ${presentation.effortLabel}` : ""}`
            : gt`Advisory evaluator (anonymous counters only)`,
          postCount > 0 ? gt`${{ count: postCount }} post(s)` : null,
          error,
        ].filter((line): line is string => line !== null && line.length > 0);

        return (
          <Tooltip key={participant.id}>
            <TooltipTrigger
              render={
                <span
                  tabIndex={0}
                  data-participant-state={state}
                  className={cn(
                    "inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-2xs transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                    active
                      ? "border-success/40 bg-success/10 text-foreground"
                      : state === "failed"
                        ? "border-warning/45 bg-warning-surface text-foreground"
                        : state === "queued"
                          ? "border-info/35 bg-info/8 text-foreground"
                          : "border-border/70 bg-card/70 text-muted-foreground",
                  )}
                >
                  {participant.isDecision ? (
                    <CompassIcon aria-hidden className={cn("size-3 shrink-0", accent.text)} />
                  ) : presentation ? (
                    <ParticipantProviderIcon presentation={presentation} className="size-3" />
                  ) : null}
                  {participant.role === "chair" ? (
                    <CrownIcon aria-hidden className="size-2.5 shrink-0 text-warning" />
                  ) : null}
                  <span
                    className={cn(
                      "max-w-28 truncate font-medium",
                      active || state === "failed" ? accent.text : "text-foreground/85",
                    )}
                  >
                    {displayName}
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-4xs tabular-nums">
                    <StateGlyph state={state} />
                    <span>{label}</span>
                    {elapsed ? <span className="text-muted-foreground">{elapsed}</span> : null}
                    {postCount > 0 && !active ? (
                      <span className="text-muted-foreground">×{postCount}</span>
                    ) : null}
                  </span>
                </span>
              }
            />
            <TooltipPopup>
              <div className="flex max-w-xs flex-col gap-0.5 text-xs">
                {tooltipLines.map((line) => (
                  <span
                    key={line}
                    className={
                      line === tooltipLines[0]
                        ? "font-medium"
                        : line === tooltipLines[1]
                          ? "font-mono text-2xs text-muted-foreground"
                          : "text-2xs text-muted-foreground"
                    }
                  >
                    {line}
                  </span>
                ))}
              </div>
            </TooltipPopup>
          </Tooltip>
        );
      })}
    </div>
  );
}

function TypingIndicatorBar(props: {
  readonly statuses: readonly ForumParticipantStatus[];
  readonly entriesById: ReadonlyMap<string, ProviderInstanceEntry>;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const { statuses, entriesById, nowMs } = props;
  const active = statuses.filter((entry) => isParticipantActivelyWorking(entry.state));
  const queued = statuses.filter((entry) => entry.state === "queued");
  if (active.length === 0 && queued.length === 0) return null;

  const typing = active.filter((entry) => entry.state !== "evaluating");
  const evaluating = active.filter((entry) => entry.state === "evaluating");
  const names = typing.map((entry) => entry.participant.roleLabel);
  const longestStart = active.reduce<number | null>((earliest, entry) => {
    if (entry.startedAtMs === null) return earliest;
    if (earliest === null || entry.startedAtMs < earliest) return entry.startedAtMs;
    return earliest;
  }, null);
  const elapsed = longestStart !== null ? formatElapsedCompact(nowMs - longestStart) : null;

  const headline =
    names.length === 1
      ? gt`${{ name: names[0]! }} is typing…`
      : names.length === 2
        ? gt`${{ first: names[0]! }} and ${{ second: names[1]! }} are typing…`
        : names.length > 2
          ? gt`${{ names: names.join(", ") }} are typing…`
          : "";

  return (
    <div
      data-slot="all-hands-typing-bar"
      role="status"
      aria-live="polite"
      className="flex items-center gap-2 border-t border-border/50 bg-muted/25 px-4 py-1.5 text-xs text-muted-foreground"
    >
      <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-2">
        {active.length > 0 ? (
          <div className="flex shrink-0 -space-x-1.5">
            {active.slice(0, 4).map(({ participant }) => (
              <ParticipantAvatar
                key={participant.id}
                size="sm"
                accentIndex={participant.accentIndex}
                isDecision={participant.isDecision}
                presentation={
                  participant.target
                    ? resolveModelPresentation(participant.target, entriesById)
                    : null
                }
              />
            ))}
            {active.length > 4 ? (
              <span className="inline-flex size-5 items-center justify-center rounded-full border border-border bg-muted text-4xs font-medium text-foreground">
                +{active.length - 4}
              </span>
            ) : null}
          </div>
        ) : (
          <ClockIcon aria-hidden className="size-3.5 shrink-0 text-info" />
        )}

        {active.length > 0 ? <TypingDots className="text-success" /> : null}

        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
          {headline ? <span className="font-medium text-foreground/90">{headline}</span> : null}
          {evaluating.length > 0 ? (
            <span className="inline-flex items-center gap-1 text-info">
              <CompassIcon aria-hidden className="size-3 shrink-0" />
              <span>{gt`Gemini Decision 2 evaluating…`}</span>
            </span>
          ) : null}
          {queued.length > 0 ? (
            <span className="text-2xs">
              {gt`${{ count: queued.length }} queued (${{ names: queued.map((q) => q.participant.roleLabel).join(", ") }})`}
            </span>
          ) : null}
        </div>

        {elapsed ? (
          <span className="ml-auto shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
            {elapsed}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function TeamDetailsDrawer(props: {
  readonly roster: SwarmTeam;
  readonly statuses: readonly ForumParticipantStatus[];
  readonly entriesById: ReadonlyMap<string, ProviderInstanceEntry>;
}) {
  const gt = useGT();
  const { roster, statuses, entriesById } = props;
  const forumConfig = roster.forum;
  if (!forumConfig) return null;

  const chair = resolveModelPresentation(forumConfig.chair, entriesById);
  const evaluator =
    forumConfig.evaluator === "decision"
      ? null
      : resolveModelPresentation(forumConfig.evaluator, entriesById);
  const statusByIndex = new Map<string, ForumParticipantStatus>();
  for (const status of statuses) statusByIndex.set(status.participant.id, status);
  const memberStatuses = statuses.filter((s) => s.participant.role === "member");
  const chairStatus = statuses.find((s) => s.participant.role === "chair");
  const evaluatorStatus = statuses.find((s) => s.participant.role === "evaluator");

  function renderStateTag(entry: ForumParticipantStatus | undefined) {
    if (!entry) return null;
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-1.5 py-0.5 text-4xs text-foreground">
        <StateGlyph state={entry.state} />
        <span>{stateLabel(entry.state, gt, entry.hasOutput)}</span>
      </span>
    );
  }

  return (
    <div
      className="shrink-0 border-b border-border/70 bg-muted/30 px-4 py-2.5"
      data-slot="all-hands-team-details"
    >
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
          <span className="font-medium text-foreground">
            <T>All Hands team</T>
          </span>
          <span className="tabular-nums">
            <T>
              Limit: <Var>{forumConfig.maxPosts}</Var> posts (last slot reserved for chair)
            </T>
          </span>
        </div>
        <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-card/80">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <Badge size="sm" variant="outline">
                <CrownIcon aria-hidden className="mr-1 size-3 text-warning" />
                <T>Chair</T>
              </Badge>
              <ParticipantProviderIcon presentation={chair} />
              <span className="truncate font-medium text-foreground">{chair.label}</span>
              <span className="hidden truncate font-mono text-2xs text-muted-foreground sm:inline">
                {chair.identity}
              </span>
            </div>
            <div className="flex items-center gap-2">
              {renderStateTag(chairStatus)}
              <span className="text-2xs text-muted-foreground">
                {chair.effortLabel
                  ? gt`Effort: ${{ effort: chair.effortLabel }}`
                  : gt`Default effort`}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <Badge size="sm" variant="info">
                <T>Evaluator</T>
              </Badge>
              {evaluator ? (
                <>
                  <ParticipantProviderIcon presentation={evaluator} />
                  <span className="truncate font-medium text-foreground">{evaluator.label}</span>
                  <span className="hidden truncate font-mono text-2xs text-muted-foreground sm:inline">
                    {evaluator.identity}
                  </span>
                </>
              ) : (
                <>
                  <CompassIcon aria-hidden className="size-3.5 shrink-0 text-info" />
                  <span className="font-medium text-foreground">{gt`Gemini Decision 2`}</span>
                </>
              )}
            </div>
            <div className="flex items-center gap-2">
              {renderStateTag(evaluatorStatus)}
              <span className="text-2xs text-muted-foreground">
                {evaluator?.effortLabel
                  ? gt`Effort: ${{ effort: evaluator.effortLabel }}`
                  : gt`Anonymous counts only`}
              </span>
            </div>
          </div>

          {roster.helpers.map((helper, index) => {
            const member = helper.target
              ? resolveModelPresentation(helper.target, entriesById)
              : null;
            const entry = memberStatuses[index];
            return (
              <div
                key={helper.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Badge size="sm" variant="secondary">
                    {helper.role}
                  </Badge>
                  {member ? (
                    <>
                      <ParticipantProviderIcon presentation={member} />
                      <span className="truncate font-medium text-foreground">{member.label}</span>
                      <span className="hidden truncate font-mono text-2xs text-muted-foreground sm:inline">
                        {member.identity}
                      </span>
                    </>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  {renderStateTag(entry)}
                  <span className="text-2xs text-muted-foreground">
                    {member?.effortLabel
                      ? gt`Effort: ${{ effort: member.effortLabel }}`
                      : gt`Default effort`}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function forumKindBadgeLabel(
  forum: ForumEntry,
  gt: ReturnType<typeof useGT>,
): { label: string; variant: "outline" | "secondary" | "info" | "warning" | "success" } | null {
  switch (forum.kind) {
    case "challenge":
      return { label: gt`Challenge`, variant: "warning" };
    case "reply":
      return { label: gt`Reply`, variant: "secondary" };
    case "advice":
      return {
        label: forum.recommendation ? gt`Advice: ${{ action: forum.recommendation }}` : gt`Advice`,
        variant: "info",
      };
    case "verdict":
      return { label: gt`Verdict`, variant: "success" };
    case "finding":
      return { label: gt`Finding`, variant: "outline" };
    default:
      return null;
  }
}

export function ForumRoom(props: ForumRoomProps) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [teamOpen, setTeamOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<number>();
  const [retryOpen, setRetryOpen] = useState(false);
  const [retryNote, setRetryNote] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const composer = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const messages: readonly ForumMessage[] = props.messages
    .filter(isForumMessage)
    .sort((a, b) => a.forum.sequence - b.forum.sequence);
  const first = messages.find((m) => m.forum.kind === "open");
  const roster = first?.forum.roster;
  const resolvedRoomId = resolveForumRoomId(props.roomId, messages);
  const participants = buildForumParticipants(resolvedRoomId, roster);
  const participantsById = new Map<ThreadId, ForumParticipant>(participants.map((p) => [p.id, p]));
  const statuses = resolveForumParticipantStatuses(participants, messages, props.peerShells ?? []);
  const statusByParticipantId = new Map(statuses.map((s) => [s.participant.id, s]));
  const activeCount = statuses.filter((s) => isParticipantActivelyWorking(s.state)).length;
  const queuedCount = statuses.filter((s) => s.state === "queued").length;
  const failedCount = statuses.filter((s) => s.state === "failed").length;
  const nowMs = useElapsedTick(activeCount > 0 || queuedCount > 0);
  const messagesBySeq = new Map(messages.map((m) => [m.forum.sequence, m]));
  const phase = resolveForumRoomPhase(messages);
  const awaitingReview = phase === "awaiting_review";
  const settled = phase === "approved" || phase === "rejected" || phase === "stopped";
  const closed = awaitingReview || settled;
  const last = messages.at(-1)?.forum.kind;
  const roundMessages = resolveForumRoundMessages(messages);
  const reopenIndex = messages.findLastIndex((m) => m.forum.kind === "reopen");
  const limit = roster?.forum?.maxPosts;
  const used = roundMessages.filter(
    (m) => isReplyableForumKind(m.forum.kind) || m.forum.kind === "verdict",
  ).length;
  const spent = (reopenIndex === -1 ? messages : messages.slice(reopenIndex)).reduce(
    (n, m) => n + (m.forum.wakes?.length ?? 0),
    0,
  );
  const allPeersSettled = participants
    .filter((p) => !p.isDecision)
    .every((p) => {
      const shell = (props.peerShells ?? []).find((sh) => sh.id === p.id);
      return !shell || shell.settledOverride === "settled" || shell.settledAt !== null;
    });
  const reserved = limit !== undefined && used >= limit - 1;
  const canPost = props.canOperate && phase === "open" && !reserved && !pending && !!first;
  const entriesById = new Map(props.providers.map((entry) => [entry.instanceId, entry]));
  const status =
    phase === "approved"
      ? gt`Approved`
      : phase === "rejected"
        ? gt`Rejected`
        : phase === "stopped"
          ? gt`Stopped`
          : phase === "awaiting_review"
            ? gt`Review verdict`
            : !first
              ? gt`Loading discussion…`
              : activeCount > 0
                ? gt`${{ count: activeCount }} typing`
                : last === "failure" || failedCount > 0
                  ? gt`Needs attention`
                  : queuedCount > 0
                    ? gt`${{ count: queuedCount }} queued`
                    : limit !== undefined && spent >= limit
                      ? gt`Final wake`
                      : gt`Discussing`;

  async function sendCommand(command: string) {
    if (!props.canOperate || pending) return;
    setPending(true);
    setError("");
    try {
      await props.onPost(command);
      setRetryOpen(false);
      setRetryNote("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not update All Hands. Try again.`);
    }
    setPending(false);
  }

  async function send(stop = false) {
    if (!props.canOperate || settled || pending || (!stop && (!canPost || !draft.trim()))) return;
    setPending(true);
    setError("");
    try {
      if (stop) await props.onStop();
      else {
        await props.onPost(draft.trim(), replyTo);
        setDraft("");
        setReplyTo(undefined);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not update All Hands. Try again.`);
    }
    setPending(false);
  }

  const showHeader = !props.embedded || Boolean(roster) || (props.canOperate && !closed);

  return (
    <section
      className={cn("flex min-h-0 flex-col", props.embedded ? "w-full" : "flex-1")}
      aria-label={gt`All Hands discussion`}
    >
      {showHeader ? (
        <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/70 px-4 py-2 text-xs">
          {!props.embedded ? (
            <>
              <span className="flex items-center gap-2 font-medium" role="status">
                <span
                  className={cn(
                    "size-2 rounded-full",
                    closed
                      ? "bg-muted-foreground"
                      : activeCount > 0
                        ? "bg-success animate-pulse motion-reduce:animate-none"
                        : last === "failure" || failedCount > 0
                          ? "bg-warning"
                          : "bg-success",
                  )}
                />
                {status}
              </span>
              {limit !== undefined && (
                <span className="tabular-nums text-muted-foreground">{gt`${{ used }} / ${{ limit }} posts`}</span>
              )}
            </>
          ) : (
            <span className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground tabular-nums">
              {limit !== undefined ? gt`${{ used }} / ${{ limit }} posts` : status}
            </span>
          )}
          <div className="ml-auto flex items-center gap-1">
            {roster && (
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={teamOpen}
                onClick={() => setTeamOpen(!teamOpen)}
              >
                <UsersIcon />
                <T>Team</T>
              </Button>
            )}
            {first && props.onParent && !props.embedded && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => props.onParent?.(first.forum.author)}
              >
                <ArrowLeftIcon />
                <T>Parent task</T>
              </Button>
            )}
            {props.canOperate && !closed && (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => void send(true)}
              >
                <SquareIcon />
                <T>Stop</T>
              </Button>
            )}
          </div>
        </header>
      ) : null}
      {statuses.length > 0 && (
        <ParticipantStatusStrip statuses={statuses} entriesById={entriesById} nowMs={nowMs} />
      )}
      {teamOpen && roster && (
        <TeamDetailsDrawer roster={roster} statuses={statuses} entriesById={entriesById} />
      )}
      <div
        className={cn(
          "min-h-0 overflow-y-auto scrollbar-gutter-both bg-muted/10 px-4",
          props.embedded ? "max-h-96" : "flex-1",
        )}
        role="log"
        aria-live="polite"
      >
        {messages.length === 0 ? (
          props.embedded ? (
            <p
              data-slot="forum-loading-state"
              className="mx-auto w-full max-w-3xl py-3 text-xs text-muted-foreground"
            >
              {gt`Loading discussion…`}
            </p>
          ) : null
        ) : (
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-2.5 py-3.5">
            {roster && <ContextHandoffSeparator roster={roster} entriesById={entriesById} />}
            {messages.map((message) => {
              const { id: messageId, forum, createdAt } = message;
              const iso = DateTime.formatIso(createdAt);
              const timeText = formatShortTimestamp(iso, timestampFormat);
              const view = buildForumMessagePresentation(
                message,
                messagesBySeq,
                participantsById,
                resolvedRoomId,
              );
              const accent = accentFor(view.accentIndex);
              const senderModel = view.senderModel
                ? resolveModelPresentation(view.senderModel, entriesById)
                : null;
              const peerLiveState = statusByParticipantId.get(forum.author)?.state;
              const kindBadge = forumKindBadgeLabel(forum, gt);

              if (view.isStop || view.isLifecycleNotice) {
                const icon =
                  forum.kind === "approve" ? (
                    <CheckIcon aria-hidden className="size-3 text-success" />
                  ) : forum.kind === "reopen" ? (
                    <RotateCcwIcon aria-hidden className="size-3 text-info" />
                  ) : forum.kind === "reject" ? (
                    <XIcon aria-hidden className="size-3 text-warning" />
                  ) : (
                    <SquareIcon aria-hidden className="size-2.5" />
                  );
                return (
                  <div
                    id={id + forum.sequence}
                    key={messageId}
                    tabIndex={-1}
                    className="my-1 flex justify-center"
                  >
                    <span className="inline-flex max-w-xl items-center gap-1.5 rounded-full border border-border/70 bg-muted/60 px-3 py-1 text-2xs text-muted-foreground">
                      {icon}
                      <span className="truncate">{view.body || gt`All Hands updated.`}</span>
                      <time className="shrink-0" dateTime={iso}>
                        {timeText}
                      </time>
                    </span>
                  </div>
                );
              }

              if (view.isTopic) {
                return (
                  <article
                    id={id + forum.sequence}
                    key={messageId}
                    tabIndex={-1}
                    className="mb-1 rounded-xl border border-border/75 border-l-2 border-l-primary/70 bg-muted/40 px-3.5 py-2.5 text-sm focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <div className="mb-1 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                      <PinIcon aria-hidden className="size-3 shrink-0 text-primary" />
                      <strong className="font-semibold text-foreground">{gt`Topic`}</strong>
                      <span className="tabular-nums">#{forum.sequence}</span>
                      <time className="ml-auto" dateTime={iso}>
                        {timeText}
                      </time>
                    </div>
                    <div className="whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed text-foreground/95">
                      {view.body}
                    </div>
                  </article>
                );
              }

              if (view.isFailure) {
                return (
                  <article
                    id={id + forum.sequence}
                    key={messageId}
                    tabIndex={-1}
                    className="rounded-xl border border-warning/40 bg-warning-surface px-3.5 py-2.5 text-xs focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <div className="mb-1 flex flex-wrap items-center gap-1.5 text-warning">
                      <AlertCircleIcon aria-hidden className="size-3.5 shrink-0" />
                      <strong className="font-semibold">{gt`Needs attention`}</strong>
                      <time className="ml-auto text-muted-foreground" dateTime={iso}>
                        {timeText}
                      </time>
                    </div>
                    <div className="whitespace-pre-wrap wrap-anywhere leading-relaxed text-foreground/90">
                      {view.body}
                    </div>
                  </article>
                );
              }

              const quotePreview = view.replyPreview ? (
                <button
                  type="button"
                  aria-label={gt`Go to #${{ sequence: view.replyPreview.sequence }}`}
                  onClick={() => {
                    const target = document.getElementById(id + view.replyPreview!.sequence);
                    target?.scrollIntoView({ block: "nearest", behavior: "smooth" });
                    target?.focus();
                  }}
                  className={cn(
                    "mb-1.5 flex w-full min-w-0 cursor-pointer flex-col items-start rounded-md border-l-2 bg-muted/45 px-2.5 py-1 text-left text-2xs transition-colors hover:bg-muted/75 focus-visible:outline-2 focus-visible:outline-ring",
                    accentFor(view.replyPreview.accentIndex).borderLeft,
                  )}
                >
                  <span
                    className={cn("font-semibold", accentFor(view.replyPreview.accentIndex).text)}
                  >
                    {view.replyPreview.authorName}{" "}
                    <span className="font-normal text-muted-foreground">
                      #{view.replyPreview.sequence}
                    </span>
                  </span>
                  <span className="w-full truncate text-muted-foreground">
                    {view.replyPreview.excerpt}
                  </span>
                </button>
              ) : null;

              if (view.isHuman) {
                return (
                  <article
                    id={id + forum.sequence}
                    key={messageId}
                    tabIndex={-1}
                    data-forum-sender="human"
                    className="ml-auto w-full max-w-[85%] rounded-2xl rounded-tr-sm border border-primary/25 bg-primary/12 px-3.5 py-2.5 text-sm shadow-2xs focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <div className="mb-1 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                      <strong className="font-semibold text-primary">{gt`You`}</strong>
                      <span className="tabular-nums">#{forum.sequence}</span>
                      <time className="ml-auto" dateTime={iso}>
                        {timeText}
                      </time>
                    </div>
                    {quotePreview}
                    <div className="whitespace-pre-wrap wrap-anywhere leading-relaxed text-foreground">
                      {view.body}
                    </div>
                    {canPost && isReplyableForumKind(forum.kind) ? (
                      <div className="mt-1.5 flex justify-end">
                        <Button
                          variant="ghost"
                          size="xs"
                          aria-label={gt`Reply to message #${{ sequence: forum.sequence }}`}
                          onClick={() => {
                            setReplyTo(forum.sequence);
                            composer.current?.focus();
                          }}
                        >
                          <CornerUpLeftIcon className="size-3" />
                          <T>Reply</T>
                        </Button>
                      </div>
                    ) : null}
                  </article>
                );
              }

              return (
                <div key={messageId} className="flex items-start gap-2.5">
                  <ParticipantAvatar
                    accentIndex={view.accentIndex}
                    isDecision={view.isDecision}
                    presentation={senderModel}
                    liveState={peerLiveState}
                  />
                  <article
                    id={id + forum.sequence}
                    tabIndex={-1}
                    data-forum-sender={view.senderRole}
                    className={cn(
                      "min-w-0 flex-1 max-w-[90%] rounded-2xl rounded-tl-sm border px-3.5 py-2.5 text-sm shadow-2xs focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      view.isVerdict ? "border-success/45 bg-card" : "border-border/75 bg-card/90",
                    )}
                  >
                    <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-2xs">
                      {view.isVerdict ? (
                        <GavelIcon aria-hidden className="size-3.5 shrink-0 text-success" />
                      ) : view.senderRole === "chair" ? (
                        <CrownIcon aria-hidden className="size-3 shrink-0 text-warning" />
                      ) : null}
                      <strong className={cn("font-semibold", accent.text)}>
                        {view.senderName}
                      </strong>
                      {senderModel ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span
                                tabIndex={0}
                                className="rounded bg-muted/70 px-1.5 py-0.5 font-normal text-4xs text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
                              >
                                {senderModel.label}
                              </span>
                            }
                          />
                          <TooltipPopup>
                            <span className="font-mono text-2xs">
                              {senderModel.identity}
                              {senderModel.effortLabel ? ` · ${senderModel.effortLabel}` : ""}
                            </span>
                          </TooltipPopup>
                        </Tooltip>
                      ) : null}
                      {kindBadge ? (
                        <Badge size="sm" variant={kindBadge.variant}>
                          {kindBadge.label}
                        </Badge>
                      ) : null}
                      <span className="ml-auto inline-flex items-center gap-1.5 text-muted-foreground">
                        <span className="tabular-nums">#{forum.sequence}</span>
                        <time dateTime={iso}>{timeText}</time>
                      </span>
                    </div>
                    {quotePreview}
                    {view.isVerdict && view.verdictFields.length > 0 ? (
                      <dl className="flex flex-col gap-2 text-sm leading-relaxed">
                        {view.verdictFields.map((field) => (
                          <div key={field.label}>
                            <dt className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                              {field.label}
                            </dt>
                            <dd className="whitespace-pre-wrap wrap-anywhere text-foreground">
                              {field.value}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    ) : (
                      <div className="whitespace-pre-wrap wrap-anywhere leading-relaxed text-foreground/95">
                        {view.body}
                      </div>
                    )}
                    {canPost && isReplyableForumKind(forum.kind) ? (
                      <div className="mt-1.5 flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="xs"
                          aria-label={gt`Reply to message #${{ sequence: forum.sequence }}`}
                          onClick={() => {
                            setReplyTo(forum.sequence);
                            composer.current?.focus();
                          }}
                        >
                          <CornerUpLeftIcon className="size-3" />
                          <T>Reply</T>
                        </Button>
                      </div>
                    ) : null}
                  </article>
                </div>
              );
            })}
          </div>
        )}
      </div>
      {!closed && (activeCount > 0 || queuedCount > 0) ? (
        <TypingIndicatorBar statuses={statuses} entriesById={entriesById} nowMs={nowMs} />
      ) : null}
      <footer className="border-t border-border/70 px-4 py-2.5 text-xs text-muted-foreground">
        <div className="mx-auto max-w-3xl">
          {error && (
            <div role="alert" className="mb-2 text-error">
              {error}
            </div>
          )}
          {awaitingReview ? (
            <div data-slot="all-hands-verdict-actions" className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <GavelIcon aria-hidden className="size-3.5 text-warning" />
                  <T>Verdict ready for review</T>
                </span>
                {props.canOperate ? (
                  <div className="ml-auto flex flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      disabled={pending}
                      onClick={() => void sendCommand("/approve")}
                    >
                      <CheckIcon />
                      <T>Approve</T>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={pending}
                      onClick={() => void sendCommand("/reject")}
                    >
                      <XIcon />
                      <T>Reject</T>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={pending}
                      onClick={() => setRetryOpen(!retryOpen)}
                    >
                      <RotateCcwIcon />
                      <T>Retry discussion</T>
                    </Button>
                  </div>
                ) : null}
              </div>
              {retryOpen && props.canOperate ? (
                <div className="flex items-end gap-2">
                  <Textarea
                    aria-label={gt`Focus for deeper discussion`}
                    placeholder={gt`Optional focus: what data should they verify or dig deeper into?`}
                    rows={2}
                    maxLength={6000}
                    value={retryNote}
                    onChange={(e) => setRetryNote(e.target.value)}
                  />
                  <Button
                    size="sm"
                    disabled={pending}
                    onClick={() =>
                      void sendCommand(retryNote.trim() ? `/retry ${retryNote.trim()}` : "/retry")
                    }
                  >
                    <RotateCcwIcon />
                    <T>Reopen</T>
                  </Button>
                </div>
              ) : null}
              <p className="text-2xs text-muted-foreground">
                <T>Approving sends the verdict to the main thread and settles these sub-threads.</T>
              </p>
            </div>
          ) : phase === "approved" ? (
            <span className="inline-flex items-center gap-1.5 text-success">
              <CheckIcon aria-hidden className="size-3.5" />
              {allPeersSettled
                ? gt`Approved · verdict sent to main thread and sub-threads settled.`
                : gt`Approved · verdict sent to main thread · settling sub-threads…`}
            </span>
          ) : phase === "rejected" ? (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <XIcon aria-hidden className="size-3.5" />
              {allPeersSettled
                ? gt`Rejected · sub-threads settled without steering the main thread.`
                : gt`Rejected · settling sub-threads without steering the main thread…`}
            </span>
          ) : phase === "stopped" ? (
            gt`Stopped without a verdict.`
          ) : !props.canOperate ? (
            gt`Read-only discussion.`
          ) : reserved ? (
            gt`Last post reserved for the chair.`
          ) : (
            <>
              {replyTo !== undefined && (
                <div className="mb-1.5 flex items-center gap-2 rounded-md border-l-2 border-l-primary bg-muted/40 px-2 py-1 text-2xs">
                  <CornerUpLeftIcon aria-hidden className="size-3 shrink-0 text-primary" />
                  <span className="min-w-0 flex-1 truncate text-foreground">
                    {gt`Replying to #${{ sequence: replyTo }}`}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={gt`Cancel reply`}
                    onClick={() => setReplyTo(undefined)}
                  >
                    <XIcon className="size-3" />
                  </Button>
                </div>
              )}
              <div className="flex items-end gap-2">
                <Textarea
                  ref={composer}
                  aria-label={gt`Reply to All Hands`}
                  placeholder={gt`Share evidence or ask a question…`}
                  disabled={!canPost}
                  rows={2}
                  maxLength={6000}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (
                      e.key === "Enter" &&
                      !e.nativeEvent.isComposing &&
                      (e.metaKey || e.ctrlKey)
                    ) {
                      e.preventDefault();
                      void send();
                    }
                  }}
                />
                <Button disabled={!canPost || !draft.trim()} onClick={() => void send()}>
                  <SendIcon />
                  <T>Post</T>
                </Button>
              </div>
            </>
          )}
        </div>
      </footer>
    </section>
  );
}

/**
 * Keeps an All Hands discussion inside its originating thread with an inline
 * context-handoff header row matching cross-provider handoffs.
 */
export function InlineAllHandsPanel(props: InlineAllHandsPanelProps) {
  const gt = useGT();
  const messages: readonly ForumMessage[] = props.messages
    .filter(isForumMessage)
    .sort((a, b) => a.forum.sequence - b.forum.sequence);
  const first = messages.find((m) => m.forum.kind === "open");
  const roster = first?.forum.roster;
  const forumConfig = roster?.forum;
  const last = messages.at(-1)?.forum.kind;
  const phase = resolveForumRoomPhase(messages);
  const closed = phase === "approved" || phase === "rejected" || phase === "stopped";
  const awaitingReview = phase === "awaiting_review";
  const resolvedRoomId = resolveForumRoomId(props.roomId, messages);
  const participants = buildForumParticipants(resolvedRoomId, roster);
  const statuses = resolveForumParticipantStatuses(participants, messages, props.peerShells ?? []);
  const activePeers = statuses.filter((s) => isParticipantActivelyWorking(s.state));
  const queuedCount = statuses.filter((s) => s.state === "queued").length;
  const failedCount = statuses.filter((s) => s.state === "failed").length;
  const [userExpanded, setUserExpanded] = useState<boolean | undefined>(undefined);
  const expanded = userExpanded ?? props.defaultExpanded ?? (!closed || awaitingReview);
  const entriesById = new Map(props.providers.map((entry) => [entry.instanceId, entry]));
  const members =
    roster?.helpers.flatMap((helper) =>
      helper.target
        ? [
            {
              key: helper.id,
              role: helper.role,
              presentation: resolveModelPresentation(helper.target, entriesById),
            },
          ]
        : [],
    ) ?? [];
  const chair = forumConfig ? resolveModelPresentation(forumConfig.chair, entriesById) : null;
  const roundMessages = resolveForumRoundMessages(messages);
  const used = roundMessages.filter(
    (m) => isReplyableForumKind(m.forum.kind) || m.forum.kind === "verdict",
  ).length;
  const limit = forumConfig?.maxPosts;
  const handoffLabel = !first ? gt`Context handoff pending` : gt`All Hands`;
  const typingPeerCount = activePeers.filter((entry) => entry.state !== "evaluating").length;
  const evaluatingActive = activePeers.some((entry) => entry.state === "evaluating");
  const statusLabel =
    phase === "approved"
      ? gt`Approved`
      : phase === "rejected"
        ? gt`Rejected`
        : phase === "stopped"
          ? gt`Stopped`
          : phase === "awaiting_review"
            ? gt`Review verdict`
            : !first
              ? gt`Pending`
              : typingPeerCount > 0 && evaluatingActive
                ? gt`${{ count: typingPeerCount }} typing · Evaluating`
                : evaluatingActive
                  ? gt`Evaluating`
                  : typingPeerCount > 0
                    ? gt`${{ count: typingPeerCount }} typing`
                    : last === "failure" || failedCount > 0
                      ? failedCount > 0
                        ? gt`${{ count: failedCount }} failed`
                        : gt`Needs attention`
                      : queuedCount > 0
                        ? gt`${{ count: queuedCount }} queued`
                        : gt`Discussing`;

  return (
    <div
      data-slot="inline-all-hands"
      className="chat-content-lane mx-auto w-full max-w-3xl px-3 pb-2"
    >
      <div className="overflow-hidden rounded-xl border border-border/70 bg-card/85">
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? gt`Collapse All Hands` : gt`Expand All Hands`}
          onClick={() => setUserExpanded(!expanded)}
          className="flex w-full min-w-0 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-left text-xs outline-none hover:bg-muted/35 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
            <ArrowLeftRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="shrink-0 font-medium text-foreground/90">{handoffLabel}</span>
            {members.length > 0 && chair ? (
              <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-muted-foreground">
                <ParticipantProviderIcon presentation={members[0]!.presentation} />
                <span className="max-w-32 truncate">{members[0]!.presentation.label}</span>
                {members.length > 1 ? (
                  <span className="tabular-nums text-2xs">+{members.length - 1}</span>
                ) : null}
                <ArrowRightIcon aria-hidden className="size-3 shrink-0" />
                <ParticipantProviderIcon presentation={chair} />
                <span className="max-w-32 truncate font-medium text-foreground">{chair.label}</span>
              </span>
            ) : null}
          </span>

          <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
            {activePeers.length > 0 && !closed ? (
              <span className="flex shrink-0 -space-x-1.5 pr-0.5">
                {activePeers.slice(0, 3).map(({ participant }) => (
                  <ParticipantAvatar
                    key={participant.id}
                    size="sm"
                    accentIndex={participant.accentIndex}
                    isDecision={participant.isDecision}
                    presentation={
                      participant.target
                        ? resolveModelPresentation(participant.target, entriesById)
                        : null
                    }
                  />
                ))}
              </span>
            ) : null}
            <span
              className={cn(
                "size-1.5 rounded-full",
                closed
                  ? "bg-muted-foreground"
                  : awaitingReview
                    ? "bg-warning animate-pulse motion-reduce:animate-none"
                    : activePeers.length > 0
                      ? "bg-success animate-pulse motion-reduce:animate-none"
                      : last === "failure" || failedCount > 0
                        ? "bg-warning"
                        : !first
                          ? "bg-primary"
                          : "bg-success",
              )}
            />
            <span
              className={cn(activePeers.length > 0 && !closed && "font-medium text-foreground")}
            >
              {statusLabel}
            </span>
            {limit !== undefined ? (
              <span className="tabular-nums">{gt`${{ used }}/${{ limit }}`}</span>
            ) : null}
          </span>

          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
              !expanded && "-rotate-90",
            )}
          />
        </button>

        {expanded ? (
          <div className="border-t border-border/60 bg-background/60">
            <ForumRoom
              embedded
              roomId={props.roomId}
              peerShells={props.peerShells}
              messages={props.messages}
              providers={props.providers}
              canOperate={props.canOperate}
              onPost={props.onPost}
              onStop={props.onStop}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
