import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  ThreadId,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunReference,
  type WorkflowRunSubject,
} from "@t3tools/contracts";
import {
  HTML_RENDER_MAX_HEIGHT,
  HTML_RENDER_MIN_HEIGHT,
  injectHtmlRenderBootstrap,
} from "@t3tools/shared/htmlRender";
import { formatModelSlugName } from "@t3tools/shared/model";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { msg, T, useGT, useMessages, Var, ordinal, part as gtPart, plural } from "gt-react";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  ArrowUpRightIcon,
  BotIcon,
  CheckIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  HourglassIcon,
  MoonIcon,
  XIcon,
} from "lucide-react";
import { secondTick } from "@t3tools/client-runtime/clock";
import {
  Fragment,
  useEffect,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { requestConfirmDialog } from "../../confirmDialog";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { type MessageResolver } from "../../i18n/messages";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentSessionId } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { formatRelativeTime, formatRelativeTimeLabel } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  buildWorkflowFeed,
  buildWorkflowRunTree,
  buildWorkflowTimeline,
  workflowRunChildren,
  workflowAgentSummary,
  isOwnWorkflowAnswer,
  workflowAnswer,
  workflowChip,
  workflowFlowFocus,
  workflowPausedBeat,
  workflowResultLines,
  workflowResultValue,
  workflowRunNow,
  workflowRunState,
  workflowReferenceLabel,
  workflowTreeSummaryLine,
  workflowValueText,
  workflowWithdrawal,
  workflowSaidStart,
  workflowStepReferences,
  workflowStepTime,
  workflowOneLine,
  type WorkflowBeat,
  type WorkflowField,
  type WorkflowJumpTarget,
  type WorkflowQuickSteps,
  type WorkflowRunNode,
  type WorkflowRunTone,
  type WorkflowRunTree,
  type WorkflowTreeCycleNode,
  type WorkflowTreeForkNode,
  type WorkflowTreeNode,
  type WorkflowTreeSummary,
  type WorkflowValue,
} from "@t3tools/client-runtime/workflows";
import { WorkflowReferenceChip, WorkflowReferenceMark } from "./WorkflowReferences";
import WorkflowThreadPane from "./WorkflowThreadPane";
import { useWorkflowThreadOpen } from "./useWorkflowThreadOpen";
import {
  cleanRunTitle,
  cleanStepName,
  isWorkflowRunHeld,
  relativeStepName,
  type WorkflowInboxLinks,
} from "./workflowInbox.logic";

/** An agent's thread, as a step names it: the linked environment it is in, or null for this one. */
export interface WorkflowThreadTarget {
  readonly threadId: string;
  readonly environmentId: string | null;
}

// An agent that wrote a page gets a few lines of it; the rest is a click away.
const SAID_SHOWN = 320;

function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: String(squashAtomCommandFailure(result)),
    }),
  );
}

// Reads the minute tick because the compiler caches a render-time Date.now() on the timestamp.
function useNowMs(): number {
  return Date.parse(`${useNowMinute()}:00.000Z`);
}

// A time still counting is told to the second: its tenths would only flicker.
const wholeSeconds = (ms: number) => Math.max(1000, Math.round(ms / 1000) * 1000);
const elapsedOf = (beat: WorkflowBeat) =>
  beat.status === "running" ? wholeSeconds(beat.endMs - beat.startMs) : beat.endMs - beat.startMs;

const never = () => () => {};
const noTick = () => 0;

/** The clock a run is told by: to the second while it is under way, to the minute after. */
function useRunNowMs(live: boolean): number {
  const minute = useNowMs();
  const second = useSyncExternalStore(
    live ? secondTick.subscribe : never,
    live ? secondTick.getSnapshot : noTick,
    live ? secondTick.getSnapshot : noTick,
  );
  return live ? second : minute;
}

/** Coarse duration for run headers and step details: drops zero seconds and seconds past an hour. */
function formatCoarseDuration(ms: number, resolve: MessageResolver): string {
  if (!Number.isFinite(ms) || ms < 0) return formatDuration(0, resolve);
  if (ms < 60_000) return formatDuration(ms, resolve);
  const totalSeconds = Math.round(ms / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return minutes > 0 ? resolve(msg`${{ hours }}h ${{ minutes }}m`) : resolve(msg`${{ hours }}h`);
  }
  return seconds > 0
    ? resolve(msg`${{ minutes }}m ${{ seconds }}s`)
    : resolve(msg`${{ minutes }}m`);
}

/** Isolated live duration label so a 1s timer never rebuilds the run timeline tree. */
function LiveDuration({
  startMs,
  endMs,
  live,
  coarse = false,
}: {
  readonly startMs: number;
  readonly endMs: number;
  readonly live: boolean;
  readonly coarse?: boolean;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const clockMs = useRunNowMs(live);
  const raw = Math.max(0, (live ? clockMs : endMs) - startMs);
  const shown = live ? wholeSeconds(raw) : raw;
  return coarse ? formatCoarseDuration(shown, m) : workflowStepTime(shown, m, locale);
}

/** Isolated countdown for a sleeping step so it ticks without rebuilding the run tree. */
function LiveSleepCountdown({ wakesMs }: { readonly wakesMs: number }) {
  const gt = useGT();
  const m = useMessages();
  const clockMs = useRunNowMs(true);
  return Number.isFinite(wakesMs) && wakesMs > clockMs
    ? gt`wakes in ${{ duration: formatDuration(wholeSeconds(wakesMs - clockMs), m) }}`
    : gt`about to wake`;
}

function stepHasMeaningfulDetails(beat: WorkflowBeat, touchedCount: number): boolean {
  if (touchedCount > 0) return true;
  if (beat.status === "failed" || beat.status === "running") return true;
  if (beat.kind !== "step") return true;
  return workflowResultValue(beat.result) !== null;
}

const LONG_HEX_RE = /\b[0-9a-f]{32,64}\b/gi;

function shortenLongHex(text: string): string {
  return text.replace(LONG_HEX_RE, (match) => match.slice(0, 7));
}

function stepAsideSummary(result: WorkflowBeat["result"]): string | null {
  let fallback: string | null = null;
  for (const line of workflowResultLines(result)) {
    const trimmed = shortenLongHex(line.value.trim());
    if (trimmed === "" || trimmed.startsWith("{") || trimmed.startsWith("[")) continue;
    const labelLower = line.label?.toLowerCase() ?? null;
    if (labelLower === "round" || trimmed.toLowerCase() === "round") continue;
    if (labelLower === "outcome" || labelLower === "status") {
      if (trimmed.toLowerCase() === "ok" || trimmed.toLowerCase() === "done") {
        fallback ??= trimmed;
        continue;
      }
      return trimmed;
    }
    return line.label === null ? trimmed : `${line.label}: ${trimmed}`;
  }
  return fallback;
}

function formatRunOffset(offsetMs: number): string {
  const totalSeconds = Math.max(0, Math.round(offsetMs / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (hours > 0) return `+${hours}h ${pad(minutes)}m ${pad(seconds)}s`;
  if (minutes > 0) return `+${minutes}m ${pad(seconds)}s`;
  return `+${seconds}s`;
}

function formatClockWithSeconds(ms: number, locale: string | undefined): string {
  if (!Number.isFinite(ms)) return "";
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(ms));
}

function RelativeLabel({ value }: { readonly value: string }) {
  return formatRelativeTimeLabel(value, useNowMs());
}

const CHIP_TONES = [
  "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "bg-rose-500/15 text-rose-700 dark:text-rose-300",
] as const;

/** Which workflow a run is of, at a glance: the same letters and colour wherever it shows. */
export function WorkflowChip({ name }: { readonly name: string }) {
  const chip = workflowChip(name);
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-4 shrink-0 place-items-center rounded-sm text-4xs leading-none font-bold",
        CHIP_TONES[chip.tone],
      )}
    >
      {chip.letters}
    </span>
  );
}

// The thread list's own colours for the same states, so a run reads like a thread does.
const WORKFLOW_TONE_CLASS: Record<WorkflowRunTone, string> = {
  input: "text-warning-foreground",
  failed: "text-destructive",
  working: "text-info-foreground",
  quiet: "text-muted-foreground",
  done: "text-success-foreground",
};

export function WorkflowStateWord({ node }: { readonly node: WorkflowRunNode }) {
  const m = useMessages();
  const state = workflowRunState(node, m);
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1 text-xs font-medium whitespace-nowrap",
        WORKFLOW_TONE_CLASS[state.tone],
      )}
    >
      {state.tone === "working" ? (
        <span aria-hidden className="size-1.5 rounded-full bg-info" />
      ) : state.tone === "done" ? (
        <CheckIcon aria-hidden className="size-3" />
      ) : null}
      {state.word}
    </span>
  );
}

const nthTry = (count: number, resolve: MessageResolver) =>
  resolve(
    msg`${ordinal(
      { count },
      {
        one: gtPart`${{ count }}st try`,
        two: gtPart`${{ count }}nd try`,
        few: gtPart`${{ count }}rd try`,
        other: gtPart`${{ count }}th try`,
      },
    )}`,
  );

const queuedText = (beat: WorkflowBeat, resolve: MessageResolver) =>
  beat.ahead === undefined || beat.ahead === 0
    ? resolve(msg({ context: "a workflow step waits for a free place" })`queued, next in line`)
    : resolve(
        msg`${plural(
          { count: beat.ahead },
          {
            one: gtPart`queued, ${{ count: beat.ahead }} ahead`,
            other: gtPart`queued, ${{ count: beat.ahead }} ahead`,
          },
        )}`,
      );

export interface WorkflowRunFeedAsk {
  readonly title: string;
  readonly body: string | null;
  readonly html?: string | null | undefined;
  readonly kindLabel: string;
  readonly askedAt: string;
}

/** Resume and Stop for a run, shared by the panel's header and its action bar. */
export function useWorkflowRunControls(environmentId: EnvironmentId, run: WorkflowRun | null) {
  const gt = useGT();
  const canResume = useAtomValue(serverEnvironment.resumeWorkflowRun.permissionAtom(environmentId));
  const canCancel = useAtomValue(serverEnvironment.cancelWorkflowRun.permissionAtom(environmentId));
  const resumeCommand = useAtomCommand(serverEnvironment.resumeWorkflowRun, {
    label: "workflow resume",
  });
  const cancelCommand = useAtomCommand(serverEnvironment.cancelWorkflowRun, {
    label: "workflow cancel",
  });
  const [busy, setBusy] = useState(false);
  /** True once the run resumed. */
  const resume = async () => {
    if (busy || run === null) return false;
    const target = { environmentId, input: { runId: run.runId } };
    setBusy(true);
    const result = await resumeCommand(target);
    setBusy(false);
    reportFailure(gt`Could not resume the run`, result);
    return result._tag === "Success";
  };
  const stop = async (options?: { readonly skipConfirm?: boolean }) => {
    if (busy || run === null) return;
    const target = { environmentId, input: { runId: run.runId } };
    // Busy while the dialog is up, so a second click does not open a second one.
    setBusy(true);
    if (options?.skipConfirm !== true) {
      const confirmed = await (requestConfirmDialog(
        gt`Cancel ${{ title: run.title }}? Its agents stop and the run cannot be resumed.`,
        { variant: "destructive" },
      ) ?? Promise.resolve(false));
      if (!confirmed) return setBusy(false);
    }
    const result = await cancelCommand(target);
    setBusy(false);
    reportFailure(gt`Could not cancel the run`, result);
  };
  return {
    busy,
    canResume: canResume && run?.retired !== true,
    canCancel,
    resume,
    stop,
  };
}

/** Two-step inline stop control: never auto-focused, requires an explicit second click to cancel. */
function RunStopButton({
  busy,
  disabled,
  onConfirm,
}: {
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  const [armed, setArmed] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-disarms inline stop confirmation after 4 seconds
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 4_000);
    return () => window.clearTimeout(timer);
  }, [armed]);
  if (armed) {
    return (
      <span
        className="inline-flex shrink-0 items-center gap-1"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setArmed(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            setArmed(false);
          }
        }}
      >
        <Button
          size="compact"
          variant="destructive"
          disabled={busy || disabled}
          onClick={() => {
            setArmed(false);
            onConfirm();
          }}
        >
          {gt`Confirm stop`}
        </Button>
        <Button size="compact" variant="ghost" onClick={() => setArmed(false)}>
          {gt`Cancel`}
        </Button>
      </span>
    );
  }
  return (
    <Button
      size="compact"
      variant="ghost"
      disabled={busy || disabled}
      onClick={() => setArmed(true)}
    >
      {gt`Stop`}
    </Button>
  );
}

/** Reading column for one run: observed steps only, expanding in place. */
export function WorkflowRunFeed({
  environmentId,
  node,
  parent: listedParent,
  ask,
  links,
  isShown,
  shownThread,
  inspectedKey = null,
  onInspectKey,
  inspectorHost = null,
  onSelect,
  onOpenThread,
  onOpenReference,
  onViewDefinition,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly node: WorkflowRunNode;
  readonly parent: WorkflowRun | null;
  readonly ask: WorkflowRunFeedAsk | null;
  readonly links: WorkflowInboxLinks;
  /** Whether a sibling tab shows `reference` now. */
  readonly isShown: (reference: WorkflowRunSubject) => boolean;
  /** The agent thread a sibling tab shows now, if any. */
  readonly shownThread: { readonly thread: string; readonly env?: string } | null;
  /** Record currently open in the docked desktop right inspector, if any. */
  readonly inspectedKey?: string | null | undefined;
  /** When set (desktop), clicking any leaf record opens it on the right instead of inline. */
  readonly onInspectKey?: ((key: string | null) => void) | undefined;
  /** Portal mount point for the docked desktop right inspector. */
  readonly inspectorHost?: HTMLElement | null | undefined;
  readonly onSelect: (runId: string) => void;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
  readonly onOpenReference: (reference: WorkflowRunSubject, opener: HTMLButtonElement) => void;
  /** Open the workflow definition file for this run. */
  readonly onViewDefinition?: (() => void) | undefined;
  /** On a narrow screen, the way back to the list. */
  readonly onBack?: (() => void) | undefined;
}) {
  const { run } = node;
  const gt = useGT();
  const m = useMessages();
  const minuteMs = useNowMs();
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  // Steps already there when the run opens are simply shown; only later ones arrive with motion.
  const [openedAtMs] = useState(() => Date.now());
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({ environmentId, input: { runId: run.runId } }),
  );
  const parentId = listedParent === null ? run.parentRunId : null;
  const parentDetail = useEnvironmentQuery(
    parentId === null
      ? null
      : serverEnvironment.workflowRun({ environmentId, input: { runId: parentId } }),
  );
  const parent = listedParent ?? parentDetail.data?.run ?? null;
  const controls = useWorkflowRunControls(environmentId, run);
  const ended = run.endedAt !== null;
  const held = isWorkflowRunHeld(run);
  const steps = detail.data?.steps;
  const references = detail.data?.references ?? [];
  // Stable snapshot timestamp derived from run/step data so 1s ticking timers live only in LiveDuration leaves.
  let snapshotMs = ended
    ? Date.parse(run.endedAt)
    : Math.max(Date.parse(run.updatedAt), Date.parse(run.startedAt), minuteMs);
  if (!ended && steps !== undefined) {
    for (const step of steps) {
      const started = Date.parse(step.startedAt);
      if (Number.isFinite(started) && started > snapshotMs) snapshotMs = started;
      if (step.endedAt !== null) {
        const finished = Date.parse(step.endedAt);
        if (Number.isFinite(finished) && finished > snapshotMs) snapshotMs = finished;
      }
    }
  }
  const nowMs = ended ? Date.parse(run.endedAt) : snapshotMs;
  const feed =
    steps === undefined
      ? null
      : buildWorkflowFeed(
          buildWorkflowTimeline({
            run,
            steps,
            children: workflowRunChildren(node, detail.data),
            nowMs,
          }),
        );
  const tree =
    feed === null
      ? null
      : buildWorkflowRunTree({
          rows: feed,
          openQuestions: node.questions.map((question) => question.name),
        });
  const beats = (feed ?? []).flatMap((row) =>
    row.kind === "quick" ? [] : row.kind === "together" ? row.beats : [row],
  );
  const completedBeatCount = beats.filter((beat) => beat.status === "completed").length;
  const activeBeatCount = beats.filter((beat) => beat.status === "running").length;
  const failedBeatCount = beats.filter((beat) => beat.status === "failed").length;
  const [agentTabPref, setAgentTabPref] = useState<"output" | "chat" | null>(null);
  const runStartMs = Date.parse(run.startedAt);
  const questionOf = (beat: WorkflowBeat) =>
    beat.kind === "ask" && beat.status === "running"
      ? (node.questions.find((question) => question.name === beat.name) ?? null)
      : null;
  const loose = node.questions.filter(
    (question) => !beats.some((beat) => questionOf(beat) === question),
  );
  const pausedAt = feed === null ? null : workflowPausedBeat(feed, run.status);
  const stepCard = (beat: WorkflowBeat, inInspector = false) => (
    <WorkflowBeatCard
      environmentId={environmentId}
      beat={beat}
      child={node.children.find((child) => child.run.runId === beat.childRun?.runId) ?? null}
      nowMs={nowMs}
      inInspector={inInspector}
      onSelect={onSelect}
      onOpenThread={onOpenThread}
    />
  );
  // A list sends a large result cut short; the run itself has all of it.
  const rawResult = detail.data?.run?.result ?? run.result;
  const resultValue = workflowResultValue(rawResult);
  const pausedApart = run.status === "paused" && pausedAt === null;
  const latest = (found: ReadonlyArray<WorkflowBeat>) =>
    found.reduce<WorkflowBeat | undefined>(
      (best, beat) => (best === undefined || beat.endMs >= best.endMs ? beat : best),
      undefined,
    );
  const lastAgent = latest(
    beats.filter((beat) => beat.kind === "agent" && beat.status === "completed"),
  );
  // Short finished runs open on the last agent's reply; long grouped finished runs start folded cleanly.
  const focus =
    feed === null
      ? null
      : ended
        ? tree?.hasFoldableGroups
          ? null
          : lastAgent === undefined
            ? null
            : `step:${lastAgent.name}`
        : workflowFlowFocus({
            rows: feed,
            status: run.status,
            ended,
            questions: node.questions.map((question) => question.name),
          });
  // While a question waits, the step opened is what led up to it: the latest agent's reply, or
  // failing that the last step that left something behind. A sleep or a wait has nothing to say.
  const asking =
    focus !== null &&
    (focus.startsWith("question:") ||
      beats.some(
        (beat) =>
          `step:${beat.name}` === focus &&
          (questionOf(beat) !== null || (beat.kind === "ask" && beat.status === "running")),
      ));
  const before = asking
    ? (latest(beats.filter((beat) => beat.kind === "agent" && beat.status !== "running")) ??
      beats.findLast(
        (beat) =>
          beat.status !== "running" &&
          beat.kind !== "ask" &&
          beat.kind !== "sleep" &&
          beat.kind !== "wait" &&
          beat.kind !== "queue" &&
          stepHasMeaningfulDetails(
            beat,
            references.length > 1 ? workflowStepReferences(references, beat.name).length : 0,
          ),
      ) ??
      null)
    : null;
  const inspectOnRight = onInspectKey !== undefined;
  const automatic = inspectOnRight
    ? null
    : asking
      ? before === null
        ? null
        : `step:${before.name}`
      : focus;
  const isOpen = (key: string, defaultOpen = false): boolean =>
    toggled.get(key) ?? (defaultOpen || key === automatic);
  const toggle = (key: string, defaultOpen = false) =>
    setToggled((current) => {
      const next = new Map(current);
      const nowOpen = current.get(key) ?? (defaultOpen || key === automatic);
      next.set(key, !nowOpen);
      return next;
    });
  const toggleInspect = (key: string) => {
    if (onInspectKey === undefined) return;
    onInspectKey(inspectedKey === key ? null : key);
  };
  const jumpTo = (target: WorkflowJumpTarget) => {
    setToggled((current) => {
      const next = new Map(current);
      for (const ancestorKey of target.ancestorKeys) next.set(ancestorKey, true);
      if (target.category === "failed" && !inspectOnRight) next.set(target.key, true);
      return next;
    });
    if (inspectOnRight) {
      onInspectKey(target.key);
    }
    requestAnimationFrame(() => {
      const element = document.querySelector(`[data-timeline-key="${CSS.escape(target.key)}"]`);
      element?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  };
  const endWord =
    run.status === "completed"
      ? gt({ context: "how a workflow run ended" })`Finished`
      : run.status === "stopped"
        ? gt({ context: "how a workflow run ended" })`Stopped`
        : run.status === "skipped"
          ? gt({ context: "how a workflow run ended" })`Skipped`
          : gt({ context: "how a workflow run ended" })`Cancelled`;
  const renderBeatDetail = (
    beat: WorkflowBeat,
    helpers: ReadonlyArray<WorkflowBeat | WorkflowQuickSteps> = [],
    inInspector = false,
  ): ReactNode => {
    // With one reference, the header already says it.
    const touched = references.length > 1 ? workflowStepReferences(references, beat.name) : [];
    return (
      <div data-step={beat.name}>
        {stepCard(beat, inInspector)}
        {touched.length === 0 ? null : (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {touched.map((reference) => (
              <WorkflowReferenceChip
                key={`${reference.kind}:${reference.key}`}
                reference={reference}
                small
                open={isShown(reference)}
                onOpen={(opener) => onOpenReference(reference, opener)}
              />
            ))}
          </div>
        )}
        {helpers.length === 0 ? null : (
          <WorkflowTuckedHelpers
            helpers={helpers}
            environmentId={environmentId}
            stepCard={(helperBeat) => stepCard(helperBeat, inInspector)}
            onOpenThread={onOpenThread}
          />
        )}
      </div>
    );
  };
  const renderQuickDetail = (row: WorkflowQuickSteps, hideSingleTitle = false): ReactNode => (
    <WorkflowQuickStepsCard
      row={row}
      environmentId={environmentId}
      hideSingleTitle={hideSingleTitle}
      onOpenThread={onOpenThread}
    />
  );
  const renderMetaDetail = (key: "pause" | "end"): ReactNode => {
    if (key === "end") {
      return run.detail ? (
        <p className="text-sm break-words whitespace-pre-wrap text-muted-foreground">
          {run.detail}
        </p>
      ) : null;
    }
    return run.detail ? <PauseReason run={run} nowMs={nowMs} /> : null;
  };

  const subject = links.inApp[0];
  const failedHeadline =
    pausedAt === null
      ? gt`Paused until you resume it`
      : pausedAt.attempts > 1
        ? gt`${{ step: pausedAt.name }} failed after ${{ count: pausedAt.attempts }} attempts`
        : gt`${{ step: pausedAt.name }} failed`;
  const headline =
    ask !== null
      ? cleanRunTitle(ask.title, run.workflow)
      : held
        ? failedHeadline
        : cleanRunTitle(run.title, run.workflow);
  const status =
    ask !== null ? (
      <MetaStatus tone="input" word={ask.kindLabel}>
        <T>
          waiting{" "}
          <Var>
            <WorkflowAge value={ask.askedAt} />
          </Var>
        </T>
      </MetaStatus>
    ) : held ? (
      <MetaStatus tone="failed" word={gt({ context: "a workflow run is paused" })`Paused`}>
        <T>waiting for you</T>
      </MetaStatus>
    ) : !ended && activeBeatCount > 0 ? (
      <span className="inline-flex items-center gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-info-foreground">
          <span aria-hidden className="size-1.5 rounded-full bg-info" />
          {gt`Running · ${{ count: activeBeatCount }} live`}
        </span>
        <span className="tabular-nums">
          <LiveDuration startMs={runStartMs} endMs={snapshotMs} live coarse />
        </span>
      </span>
    ) : (
      <span className="inline-flex items-center gap-2">
        <WorkflowStateWord node={node} />
        <span className="tabular-nums">
          {run.status === "paused" ? (
            workflowRunNow(node, m, minuteMs)
          ) : (
            <LiveDuration
              startMs={runStartMs}
              endMs={ended ? Date.parse(run.endedAt) : snapshotMs}
              live={!ended}
              coarse
            />
          )}
        </span>
      </span>
    );
  const [linksOpen, setLinksOpen] = useState(() => ask !== null);
  const showNowStrip = tree !== null && tree.jumps.length > 0;
  const inspectableKeys = tree === null ? [] : collectInspectableKeys(tree.nodes);

  return (
    <article aria-label={run.title} className="flex w-full min-w-0 flex-col px-6 pt-5 pb-10">
      <header>
        {onBack === undefined ? null : (
          <Button size="compact" variant="ghost" className="-ms-2.5 mb-2" onClick={onBack}>
            <ArrowLeftIcon aria-hidden />
            <T>Back to the list</T>
          </Button>
        )}
        {parent === null ? null : (
          <button
            type="button"
            className="mb-1 block cursor-pointer text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
            onClick={() => onSelect(parent.runId)}
          >
            <T>
              Part of <Var>{parent.title}</Var>
            </T>
          </button>
        )}
        <div className="flex items-start gap-2">
          <h2 className="min-w-0 flex-1 text-xl leading-7 font-semibold break-words">
            <bdi dir={textDirection(headline)}>{headline}</bdi>
          </h2>
          <div className="flex shrink-0 items-center gap-1">
            {onViewDefinition === undefined ? null : (
              <Button size="compact" variant="ghost" onClick={onViewDefinition}>
                {gt`Definition`}
                <ArrowUpRightIcon aria-hidden className="size-3.5 opacity-60" />
              </Button>
            )}
            {ended || held ? null : (
              <RunStopButton
                busy={controls.busy}
                disabled={!controls.canCancel}
                onConfirm={() => void controls.stop({ skipConfirm: true })}
              />
            )}
          </div>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {status}
          {beats.length > 0 ? (
            <span className="inline-flex items-center gap-2 tabular-nums">
              {completedBeatCount > 0 ? (
                <span>{gt`${{ count: completedBeatCount }} done`}</span>
              ) : null}
              {failedBeatCount > 0 ? (
                <span className="text-destructive">{gt`${{ count: failedBeatCount }} failed`}</span>
              ) : null}
            </span>
          ) : null}
          <span className="font-mono text-foreground/70">{run.workflow}</span>
          <span>
            <T>
              started{" "}
              <Var>
                <RelativeLabel value={run.startedAt} />
              </Var>
            </T>
          </span>
          {run.retired ? (
            <span>
              <T>its version is no longer registered</T>
            </span>
          ) : null}
          {subject === undefined ? null : (
            <WorkflowReferenceLink
              reference={subject}
              open={isShown(subject)}
              onOpen={(opener) => onOpenReference(subject, opener)}
            />
          )}
        </div>
      </header>
      {showNowStrip && tree !== null ? <RunNowStrip jumps={tree.jumps} onJump={jumpTo} /> : null}
      {ask?.body ? (
        <ChatMarkdown
          text={ask.body}
          cwd={undefined}
          environmentId={environmentId}
          previewMarkdownFences
          className="mt-4 text-sm"
        />
      ) : null}
      {ask?.html ? <WorkflowHtmlBlock key={ask.html} html={ask.html} title={headline} /> : null}
      {held && ask === null ? (
        <div className="mt-4 space-y-2 text-sm">
          {/* A failed step's own log opens under it; only a pause with no such step says why here. */}
          {run.detail && pausedAt === null ? (
            <p className="break-words whitespace-pre-wrap">{run.detail}</p>
          ) : null}
          {pausedAt !== null && (steps ?? []).some((step) => step.status === "completed") ? (
            <p className="text-muted-foreground">
              <T>
                Paused at a checkpoint. Resume runs <Var>{pausedAt.name}</Var> again from there; the
                steps before it keep their results.
              </T>
            </p>
          ) : null}
        </div>
      ) : null}
      {links.external.length === 0 ? null : (
        <ExternalLinks
          links={links.external}
          open={linksOpen}
          onToggle={() => setLinksOpen((current) => !current)}
        />
      )}
      {ended && resultValue !== null && (!inspectOnRight || inspectorHost === null) ? (
        <WorkflowRunResultSection
          raw={rawResult}
          value={resultValue}
          environmentId={environmentId}
          title={headline}
          onOpenThread={onOpenThread}
        />
      ) : null}
      <div className={cn(showNowStrip ? "mt-3" : "mt-4 border-t")} />
      {Boolean(detail.error) || tree === null ? (
        detail.error ? (
          <p className="mt-4 text-xs text-destructive">{detail.error}</p>
        ) : (
          <p className="mt-4 text-xs text-muted-foreground" role="status">
            <T>Loading steps…</T>
          </p>
        )
      ) : (
        <div className="mt-2">
          <WorkflowTimeline
            environmentId={environmentId}
            tree={tree}
            node={node}
            references={references}
            nowMs={nowMs}
            isOpen={isOpen}
            onToggle={toggle}
            inspectedKey={inspectOnRight ? inspectedKey : null}
            onInspectKey={inspectOnRight ? toggleInspect : undefined}
            onJump={jumpTo}
            renderBeatDetail={renderBeatDetail}
            renderQuickDetail={renderQuickDetail}
            renderMetaDetail={renderMetaDetail}
            shownThread={shownThread}
            onOpenThread={onOpenThread}
            loose={loose}
            paused={pausedApart}
            asking={ask !== null}
            end={ended ? endWord : null}
            openedAtMs={openedAtMs}
          />
        </div>
      )}
      {inspectOnRight && inspectorHost !== null && onInspectKey !== undefined
        ? createPortal(
            inspectedKey !== null && tree !== null ? (
              <WorkflowRecordInspector
                key={inspectedKey}
                environmentId={environmentId}
                inspectedKey={inspectedKey}
                inspectableKeys={inspectableKeys}
                tree={tree}
                node={node}
                runStartMs={runStartMs}
                endWord={endWord}
                agentTabPref={agentTabPref}
                onAgentTabPref={setAgentTabPref}
                renderBeatDetail={(beat, helpers) => renderBeatDetail(beat, helpers, true)}
                renderQuickDetail={(row) => renderQuickDetail(row, true)}
                renderMetaDetail={renderMetaDetail}
                onSelectKey={(nextKey) => onInspectKey(nextKey)}
                onClose={() => onInspectKey(null)}
              />
            ) : (
              <WorkflowFocusPane
                environmentId={environmentId}
                node={node}
                ask={ask}
                held={held}
                ended={ended}
                headline={headline}
                beforeBeat={before}
                pausedAt={pausedAt}
                rawResult={rawResult}
                resultValue={resultValue}
                jumps={tree?.jumps ?? []}
                references={references}
                isShown={isShown}
                renderBeatDetail={(beat) => renderBeatDetail(beat, [], true)}
                onJump={jumpTo}
                onOpenThread={onOpenThread}
                onOpenReference={onOpenReference}
              />
            ),
            inspectorHost,
          )
        : null}
      {references.length === 0 || (inspectOnRight && inspectorHost !== null) ? null : (
        <section aria-label={gt`What the run touched`} className="mt-5 border-t pt-4">
          <h3 className="text-xs font-medium text-muted-foreground">
            <T context="the issues, pull requests and threads a workflow run touched">Touched</T>
          </h3>
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {references.map((reference) => (
              <li key={`${reference.kind}:${reference.key}`} className="min-w-0">
                <WorkflowReferenceChip
                  reference={reference}
                  open={isShown(reference)}
                  onOpen={(opener) => onOpenReference(reference, opener)}
                />
              </li>
            ))}
          </ul>
        </section>
      )}
    </article>
  );
}

/** Sandboxed inline HTML render for any workflow ask or result that provides an HTML document. */
function WorkflowHtmlBlock({ html, title }: { readonly html: string; readonly title: string }) {
  const [height, setHeight] = useState(240);
  const [blobUrl] = useState(() =>
    URL.createObjectURL(
      new Blob([injectHtmlRenderBootstrap(html)], { type: "text/html;charset=utf-8" }),
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes the blob URL created for the sandboxed iframe on unmount
  useEffect(() => () => URL.revokeObjectURL(blobUrl), [blobUrl]);
  return (
    <div
      className="mt-4 overflow-hidden rounded-lg border border-border/60"
      style={{
        height: Math.max(HTML_RENDER_MIN_HEIGHT, Math.min(HTML_RENDER_MAX_HEIGHT, height)),
      }}
    >
      <HtmlRenderDocument
        src={blobUrl}
        title={title}
        containScroll
        className="size-full"
        onContentHeight={setHeight}
      />
    </div>
  );
}

/**
 * Quiet presentation of workflow-provided external links. Up to three render inline; larger sets
 * collapse behind a generic disclosure and pair matching `before` / `after` labels if present.
 */
function ExternalLinks({
  links,
  open,
  onToggle,
}: {
  readonly links: ReadonlyArray<{ readonly label: string; readonly url: string }>;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  if (links.length <= 3) {
    return (
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1">
        {links.map((link) => (
          <a
            key={link.url}
            href={link.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
          >
            {link.label}
            <ExternalLinkIcon aria-hidden className="size-3 opacity-60" />
          </a>
        ))}
      </div>
    );
  }
  // Group matching `<scene> before` / `<scene> after` captures into one row each.
  const rows: Array<
    | { readonly kind: "pair"; readonly scene: string; before?: string; after?: string }
    | { readonly kind: "single"; readonly label: string; readonly url: string }
  > = [];
  const pairIndex = new Map<string, number>();
  for (const link of links) {
    const match = link.label.match(/^(.*?)\s+(before|after)$/i);
    if (match?.[1] && match[2]) {
      const scene = match[1].trim();
      const side = match[2].toLowerCase() as "before" | "after";
      const key = scene.toLowerCase();
      const existingIdx = pairIndex.get(key);
      if (existingIdx !== undefined) {
        const entry = rows[existingIdx];
        if (entry?.kind === "pair" && entry[side] === undefined) {
          entry[side] = link.url;
          continue;
        }
      }
      pairIndex.set(key, rows.length);
      rows.push({ kind: "pair", scene, [side]: link.url });
    } else {
      rows.push({ kind: "single", label: link.label, url: link.url });
    }
  }
  return (
    <div className="mt-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")}
        />
        <span>{gt`Links · ${{ count: links.length }}`}</span>
      </button>
      {open ? (
        <ul className="mt-2 divide-y divide-border/50 text-xs">
          {rows.map((row) =>
            row.kind === "pair" ? (
              <li
                key={`pair:${row.scene}:${row.before ?? ""}:${row.after ?? ""}`}
                className="flex items-center justify-between gap-4 py-1.5"
              >
                <span className="min-w-0 flex-1 truncate text-muted-foreground">{row.scene}</span>
                <span className="flex shrink-0 items-center gap-3">
                  {row.before === undefined ? null : (
                    <a
                      href={row.before}
                      target="_blank"
                      rel="noreferrer"
                      className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    >
                      <T context="screenshot taken before a change">Before</T>
                    </a>
                  )}
                  {row.after === undefined ? null : (
                    <a
                      href={row.after}
                      target="_blank"
                      rel="noreferrer"
                      className="text-foreground underline-offset-2 hover:underline"
                    >
                      <T context="screenshot taken after a change">After</T>
                    </a>
                  )}
                </span>
              </li>
            ) : (
              <li key={row.url} className="flex items-center justify-between gap-4 py-1.5">
                <a
                  href={row.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-w-0 items-center gap-1.5 truncate text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                >
                  <span className="truncate">{row.label}</span>
                  <ExternalLinkIcon aria-hidden className="size-3 shrink-0 opacity-60" />
                </a>
              </li>
            ),
          )}
        </ul>
      ) : null}
    </div>
  );
}

/** The meta line's state: a colored word for the status, then how long. */
function MetaStatus({
  tone,
  word,
  children,
}: {
  readonly tone: "input" | "failed";
  readonly word: string;
  readonly children: ReactNode;
}) {
  return (
    <span className="inline-flex items-center gap-2">
      <span className={cn("font-medium", WORKFLOW_TONE_CLASS[tone])}>{word}</span>
      <span>{children}</span>
    </span>
  );
}

/** Sticky NOW bar listing active, asking, or failed beats as 1-click jump chips. */
function RunNowStrip({
  jumps,
  onJump,
}: {
  readonly jumps: ReadonlyArray<WorkflowJumpTarget>;
  readonly onJump: (target: WorkflowJumpTarget) => void;
}) {
  const gt = useGT();
  const ordered = [
    ...jumps.filter((jump) => jump.category === "asking"),
    ...jumps.filter((jump) => jump.category === "failed"),
    ...jumps.filter((jump) => jump.category === "running"),
  ];
  const shown = ordered.slice(0, 5);
  const overflow = ordered.length - shown.length;
  const formatPool = (pool: string) => gt`Waited for ${{ pool }}`;
  const topCategory = ordered[0]?.category ?? "running";
  const labelClass =
    topCategory === "asking"
      ? "text-warning-foreground"
      : topCategory === "failed"
        ? "text-destructive"
        : "text-info-foreground";

  return (
    <div className="sticky top-0 z-20 -mx-6 mt-3 flex items-center gap-2 border-y border-border/60 bg-background/95 px-6 py-1.5 backdrop-blur-xs">
      <span className={cn("shrink-0 text-2xs font-semibold tracking-wider uppercase", labelClass)}>
        <T context="sticky strip showing currently active workflow steps">Now</T>
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {shown.map((jump) => {
          const cleaned = cleanStepName(jump.beatName, formatPool);
          const shortName = cleaned.split(" · ").at(-1) ?? cleaned;
          const dotClass =
            jump.category === "asking"
              ? "bg-warning"
              : jump.category === "failed"
                ? "bg-destructive"
                : "bg-info";
          const pillTone =
            jump.category === "asking"
              ? "bg-warning/10 text-warning-foreground hover:bg-warning/20"
              : jump.category === "failed"
                ? "bg-destructive/10 text-destructive hover:bg-destructive/20"
                : "bg-info/10 text-info-foreground hover:bg-info/20";
          return (
            <button
              key={jump.key}
              type="button"
              onClick={() => onJump(jump)}
              className={cn(
                "inline-flex max-w-[180px] cursor-pointer items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                pillTone,
              )}
            >
              <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
              <span className="truncate">{shortName}</span>
            </button>
          );
        })}
        {overflow > 0 ? (
          <button
            type="button"
            onClick={() => onJump(ordered[shown.length]!)}
            className="cursor-pointer rounded-md px-1.5 py-0.5 font-mono text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
          >
            {`+${overflow}`}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** How long ago, in the compact form a row's age uses. */
export function WorkflowAge({ value }: { readonly value: string }) {
  return formatRelativeTime(value, useNowMs())?.value ?? null;
}

/** The run's subject in its meta line, as a link that opens it in a tab beside the run. */
function WorkflowReferenceLink({
  reference,
  open,
  onOpen,
}: {
  readonly reference: WorkflowRunSubject;
  readonly open: boolean;
  readonly onOpen: (opener: HTMLButtonElement) => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={open}
      className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-info-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
      onClick={(event) => onOpen(event.currentTarget)}
    >
      <WorkflowReferenceMark reference={reference} />
      {workflowReferenceLabel(reference)}
    </button>
  );
}

/** Why an automatically retrying run paused, and when it tries again. */
function PauseReason({ run, nowMs }: { readonly run: WorkflowRun; readonly nowMs: number }) {
  const gt = useGT();
  const m = useMessages();
  const resumes = run.resumesAt === null ? Number.NaN : Date.parse(run.resumesAt);
  return (
    <div className="space-y-1 text-sm">
      <p className="break-words whitespace-pre-wrap">{run.detail}</p>
      {Number.isFinite(resumes) ? (
        <p className="text-xs text-muted-foreground">
          {resumes > nowMs
            ? gt`tries again by itself in ${{ duration: formatDuration(wholeSeconds(resumes - nowMs), m) }}`
            : gt`about to try again by itself`}
        </p>
      ) : null}
    </div>
  );
}

type StepTone = "working" | "input" | "quiet" | "done" | "failed" | "ended";

// Colour says what is live: blue for work under way, amber for a person's turn. Done is quiet.
const RING: Record<StepTone, string> = {
  working: "stroke-info",
  input: "stroke-warning",
  quiet: "stroke-muted-foreground/60",
  done: "stroke-muted-foreground/45",
  failed: "stroke-destructive",
  ended: "stroke-muted-foreground/60",
};

const VERB_TONE = {
  working: "text-info-foreground",
  input: "text-warning-foreground",
  quiet: "text-muted-foreground",
  failed: "text-destructive",
} as const;

/**
 * A step's place on the rail: a ring, filled while it works, ticked when it is done. `pulse` and
 * `draw` never change for a step, so each plays once, when its part of the mark first appears.
 */
function StepMark({
  tone,
  pulse,
  draw,
  group = false,
}: {
  readonly tone: StepTone;
  /** It started while the run was open here. */
  readonly pulse: boolean;
  /** It ended while the run was open here. */
  readonly draw: boolean;
  /** Foldable group container uses a subtle square mark when completed. */
  readonly group?: boolean;
}) {
  if (tone === "done") {
    return (
      <span aria-hidden className="relative z-10 grid size-5 shrink-0 place-items-center">
        <span
          className={cn(
            "size-2 bg-muted-foreground/45 ring-2 ring-background",
            group ? "rounded-xs" : "rounded-full",
            draw ? "motion-safe:animate-step-in" : null,
          )}
        />
      </span>
    );
  }
  const live = tone === "working" || tone === "input";
  return (
    <span aria-hidden className="relative z-10 grid size-5 shrink-0 place-items-center">
      {live && pulse ? (
        <span
          className={cn(
            "absolute inset-0.5 rounded-full border-2 opacity-0 motion-safe:animate-step-ping",
            tone === "input" ? "border-warning" : "border-info",
          )}
        />
      ) : null}
      <svg viewBox="0 0 20 20" className="size-5 overflow-visible">
        <circle
          cx="10"
          cy="10"
          r="8.2"
          strokeWidth="1.6"
          strokeDasharray={tone === "input" ? "2.6 2.2" : undefined}
          className={cn("fill-background", RING[tone])}
        />
        {live || tone === "quiet" ? (
          <circle
            cx="10"
            cy="10"
            r="3.4"
            className={
              tone === "input"
                ? "fill-warning"
                : tone === "quiet"
                  ? "fill-muted-foreground/60"
                  : "fill-info"
            }
          />
        ) : tone === "failed" ? (
          <path
            d="M10 6.2v4.6M10 13.6v.1"
            fill="none"
            strokeWidth={1.8}
            strokeLinecap="round"
            className="stroke-destructive"
          />
        ) : (
          <path
            d="M6.6 10h6.8"
            fill="none"
            strokeWidth={1.6}
            strokeLinecap="round"
            className="stroke-muted-foreground"
          />
        )}
      </svg>
    </span>
  );
}

/** One line of the run: its mark on the rail, name, what it is doing, a word on how it went, its time. */
function TimelineRow({
  tone,
  enters,
  draw,
  group = false,
  lead,
  name,
  note,
  verb,
  verbTone = "working",
  aside,
  asideTone,
  duration,
  action,
  expanded,
  selected = false,
  showChevron = true,
  expandable = true,
  alwaysShowChevron = false,
  muted = false,
  onPick,
  sub = false,
  timelineKey,
}: {
  readonly tone: StepTone;
  /** It started while the run was open here, so it arrives instead of just being there. */
  readonly enters: boolean;
  /** It ended while the run was open here. */
  readonly draw: boolean;
  /** Foldable group row uses a square rail mark when finished. */
  readonly group?: boolean;
  /** A small mark before the name, such as the agent's provider. */
  readonly lead?: ReactNode;
  readonly name: string;
  /** A quieter word after the name, such as the agent's model. */
  readonly note?: string | null;
  readonly verb?: ReactNode;
  readonly verbTone?: keyof typeof VERB_TONE;
  readonly aside?: string | null;
  readonly asideTone?: "failed";
  readonly duration?: ReactNode;
  /** A way out of the run from this step, such as its agent's thread; shown whether or not it is open. */
  readonly action?: ReactNode;
  /** What it did shows in place, under it. */
  readonly expanded: boolean;
  /** Row is currently selected in the docked right inspector. */
  readonly selected?: boolean;
  /** Show the disclosure chevron beside the name (hidden on desktop leaf rows that open on the right). */
  readonly showChevron?: boolean;
  /** False when expanding would add nothing beyond the row itself. */
  readonly expandable?: boolean;
  /** Keep disclosure chevron subtly visible before hover for collapsible group rows. */
  readonly alwaysShowChevron?: boolean;
  /** Quieter weight for finished helper steps. */
  readonly muted?: boolean;
  readonly onPick: () => void;
  /** A step of a fork, rendered inside the inset parallel branch table. */
  readonly sub?: boolean;
  readonly timelineKey?: string | undefined;
}) {
  const live = tone === "working" || tone === "input";
  const mark = sub ? (
    <span aria-hidden className="relative z-10 grid size-4 shrink-0 place-items-center">
      <span
        className={cn(
          "size-2 rounded-full",
          tone === "done"
            ? "bg-muted-foreground/45"
            : tone === "failed"
              ? "bg-destructive"
              : tone === "input"
                ? "bg-warning"
                : tone === "working"
                  ? "bg-info"
                  : "border border-muted-foreground/60 bg-background",
        )}
      />
    </span>
  ) : (
    <StepMark tone={tone} pulse={enters} draw={draw} group={group} />
  );
  const labelContent = (
    <>
      {mark}
      {/* Read left to right: the step, then what came of it. The name keeps its room. */}
      <span className="relative flex min-w-0 flex-1 items-baseline gap-2">
        <span className="flex max-w-[65%] min-w-0 shrink-0 items-baseline gap-1.5">
          {lead === undefined ? null : <span className="self-center">{lead}</span>}
          <span
            className={cn(
              "min-w-0 truncate text-sm",
              live || expanded || selected
                ? "font-medium text-foreground"
                : muted
                  ? "text-muted-foreground"
                  : "text-foreground/80",
            )}
          >
            {name}
          </span>
          {expandable && showChevron ? (
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 self-center text-muted-foreground transition-all",
                expanded
                  ? "rotate-90 opacity-65"
                  : alwaysShowChevron
                    ? "opacity-45 group-hover/row:opacity-80 group-focus-visible/row:opacity-80"
                    : "opacity-0 group-hover/row:opacity-60 group-focus-visible/row:opacity-60",
              )}
            />
          ) : null}
        </span>
        {note || aside ? (
          <span
            className={cn(
              "min-w-0 truncate text-xs",
              asideTone === "failed" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {aside ?? note}
          </span>
        ) : null}
      </span>
    </>
  );
  return (
    // The toggle's ::after covers the row, so a click anywhere but the action opens the step.
    <div
      data-timeline-key={timelineKey}
      className={cn(
        "group/row relative isolate flex w-full min-w-0 items-center gap-2.5",
        sub ? "py-1 ps-1" : "py-1.5",
        enters ? "motion-safe:animate-step-in" : null,
      )}
    >
      {/* The highlight starts past the mark, so the rail stays whole. */}
      {expandable ? (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-y-0 -end-2 -z-10 rounded-lg transition-colors",
            selected ? "bg-accent/80" : "group-hover/row:bg-accent/55",
            sub ? "-start-1" : "start-6",
          )}
        />
      ) : null}
      {expandable ? (
        <button
          type="button"
          data-timeline-row
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-sm text-left after:absolute after:inset-0 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
          onClick={onPick}
        >
          {labelContent}
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-2.5 text-left">{labelContent}</div>
      )}
      {action === undefined || action === null ? null : (
        <span className="relative z-10 flex shrink-0 items-center">{action}</span>
      )}
      {verb ? (
        <span className={cn("max-w-[36%] shrink-0 truncate text-xs", VERB_TONE[verbTone])}>
          {verb}
        </span>
      ) : null}
      <span className="min-w-12 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
        {duration ?? ""}
      </span>
    </div>
  );
}

/** The 1px rail beside a row: from the row above to this mark, and on to the next unless it is last. */
function Rail({ first, last }: { readonly first: boolean; readonly last: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute start-[9.5px] w-px bg-border",
        first ? "top-4" : "top-0",
        last ? "h-4" : "bottom-0",
        first && last ? "hidden" : null,
      )}
    />
  );
}

function summaryTone(summary: WorkflowTreeSummary): StepTone {
  if (summary.askingCount > 0) return "input";
  if (summary.workingCount > 0) return "working";
  if (summary.runningCount > 0) return "quiet";
  if (summary.failedCount > 0) return "failed";
  return "done";
}

/** Compact borderless matrix for structurally repeating multi-stage rounds; every cell opens its real node. */
function WorkflowCycleMatrix({
  cycle,
  inspectedKey,
  onInspectKey,
  renderCellDetail,
}: {
  readonly cycle: WorkflowTreeCycleNode;
  readonly inspectedKey?: string | null | undefined;
  readonly onInspectKey?: ((key: string) => void) | undefined;
  readonly renderCellDetail: (node: WorkflowTreeNode) => ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selectedNode =
    selectedKey === null
      ? null
      : (cycle.rounds
          .flatMap((round) => round.nodes.filter((cell): cell is WorkflowTreeNode => cell !== null))
          .find((candidate) => candidate.key === selectedKey) ?? null);

  const cellDuration = (cell: WorkflowTreeNode): ReactNode => {
    switch (cell.kind) {
      case "step":
        return (
          <LiveDuration
            startMs={cell.beat.startMs}
            endMs={cell.beat.endMs}
            live={cell.beat.status === "running"}
          />
        );
      case "quick":
        return workflowStepTime(Math.max(0, cell.row.endMs - cell.row.startMs), m, locale);
      case "fork":
      case "section":
      case "loop":
      case "cycle":
        return (
          <LiveDuration
            startMs={cell.summary.startMs}
            endMs={cell.summary.endMs}
            live={cell.summary.runningCount > 0}
          />
        );
    }
  };

  const cellTone = (cell: WorkflowTreeNode): StepTone => {
    switch (cell.kind) {
      case "step":
        return cell.beat.status === "failed"
          ? "failed"
          : cell.beat.status === "running"
            ? "working"
            : "done";
      case "quick":
        return "done";
      case "fork":
      case "section":
      case "loop":
      case "cycle":
        return summaryTone(cell.summary);
    }
  };

  const dotClass = (tone: StepTone) =>
    tone === "failed"
      ? "bg-destructive"
      : tone === "input"
        ? "bg-warning"
        : tone === "working"
          ? "bg-info"
          : "bg-muted-foreground/45";

  return (
    <div className="ms-[9.5px] border-s border-border/60 ps-4 pt-1 pb-2">
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="border-b border-border/50 text-left text-muted-foreground">
              <th className="py-1 pe-3 font-medium">
                <T context="cycle round number column">Round</T>
              </th>
              {cycle.stageNames.map((stage) => (
                <th key={stage} className="px-2 py-1 font-medium">
                  {stage}
                </th>
              ))}
              <th className="py-1 ps-2 text-right font-medium">
                <T context="total round duration column">Total</T>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/30">
            {cycle.rounds.map((round) => (
              <tr key={round.number}>
                <td className="py-1.5 pe-3 font-medium text-muted-foreground tabular-nums">
                  {gt`#${{ number: round.number }}`}
                </td>
                {cycle.stageNames.map((stage, stageIndex) => {
                  const cell = round.nodes[stageIndex] ?? null;
                  if (cell === null) {
                    return (
                      <td key={stage} className="px-2 py-1.5 text-muted-foreground/40">
                        -
                      </td>
                    );
                  }
                  const inspectKey = cell.kind === "step" ? `step:${cell.beat.name}` : cell.key;
                  const active =
                    onInspectKey !== undefined
                      ? inspectedKey === inspectKey
                      : selectedKey === cell.key;
                  const tone = cellTone(cell);
                  return (
                    <td key={cell.key} className="px-1 py-1">
                      <button
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          if (onInspectKey !== undefined) {
                            onInspectKey(inspectKey);
                          } else {
                            setSelectedKey((cur) => (cur === cell.key ? null : cell.key));
                          }
                        }}
                        className={cn(
                          "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                          active
                            ? "bg-accent font-medium text-foreground"
                            : "text-muted-foreground hover:bg-accent/55 hover:text-foreground",
                        )}
                      >
                        <span
                          aria-hidden
                          className={cn("size-1.5 shrink-0 rounded-full", dotClass(tone))}
                        />
                        <span>{cellDuration(cell)}</span>
                      </button>
                    </td>
                  );
                })}
                <td className="py-1.5 ps-2 text-right text-muted-foreground tabular-nums">
                  <LiveDuration
                    startMs={round.summary.startMs}
                    endMs={round.summary.endMs}
                    live={round.summary.runningCount > 0}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {selectedNode === null ? null : (
        <div className="mt-2 border-t border-border/50 pt-2">{renderCellDetail(selectedNode)}</div>
      )}
    </div>
  );
}

/** Quiet tucked helper steps (e.g. prepare/setup) revealed inside an expanded milestone card. */
function WorkflowTuckedHelpers({
  helpers,
  environmentId,
  stepCard,
  onOpenThread,
}: {
  readonly helpers: ReadonlyArray<WorkflowBeat | WorkflowQuickSteps>;
  readonly environmentId: EnvironmentId;
  readonly stepCard: (beat: WorkflowBeat) => ReactNode;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(() => new Set());
  const formatPool = (pool: string) => gt`Waited for ${{ pool }}`;
  const toggleKey = (key: string) =>
    setOpenKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  return (
    <div className="mt-4 border-t border-border/50 pt-3">
      <h4 className="mb-1.5 text-2xs font-medium tracking-wide text-muted-foreground/80 uppercase">
        <T context="heading above tucked helper steps inside a record inspector">Substeps</T>
      </h4>
      <ul className="space-y-0.5">
        {helpers.map((helper) => {
          if (helper.kind === "quick") {
            const key = `quick:${helper.steps[0]?.name ?? String(helper.startMs)}`;
            const expanded = openKeys.has(key);
            const names = helper.steps.map((step) => cleanStepName(step.name, formatPool));
            const label =
              names.length <= 2
                ? names.join(" · ")
                : gt`${{ names: names.slice(0, 2).join(" · ") }} and ${{ count: names.length - 2 }} more`;
            return (
              <li key={key} className="min-w-0">
                <button
                  type="button"
                  aria-expanded={expanded}
                  className="flex w-full cursor-pointer items-center gap-1.5 rounded-sm py-0.5 text-left text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                  onClick={() => toggleKey(key)}
                >
                  <ChevronRightIcon
                    aria-hidden
                    className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-90")}
                  />
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <span className="shrink-0 tabular-nums">
                    {workflowStepTime(Math.max(0, helper.endMs - helper.startMs), m, locale)}
                  </span>
                </button>
                {expanded ? (
                  <div className="ms-4 pt-1.5 pb-1">
                    <WorkflowQuickStepsCard
                      row={helper}
                      environmentId={environmentId}
                      onOpenThread={onOpenThread}
                    />
                  </div>
                ) : null}
              </li>
            );
          }
          const key = `step:${helper.name}`;
          const expanded = openKeys.has(key);
          const hasDetails = stepHasMeaningfulDetails(helper, 0);
          const cleaned = cleanStepName(helper.name, formatPool);
          const label = cleaned.split(" · ").at(-1) ?? cleaned;
          const duration = workflowStepTime(elapsedOf(helper), m, locale);
          return (
            <li key={key} className="min-w-0">
              {hasDetails ? (
                <button
                  type="button"
                  aria-expanded={expanded}
                  className="flex w-full cursor-pointer items-center gap-1.5 rounded-sm py-0.5 text-left text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                  onClick={() => toggleKey(key)}
                >
                  <ChevronRightIcon
                    aria-hidden
                    className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-90")}
                  />
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <span className="shrink-0 tabular-nums">{duration}</span>
                </button>
              ) : (
                <div className="flex items-center gap-1.5 py-0.5 ps-4.5 text-xs text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <span className="shrink-0 tabular-nums">{duration}</span>
                </div>
              )}
              {expanded ? <div className="ms-4 pt-1.5 pb-1">{stepCard(helper)}</div> : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

type InspectedTarget =
  | {
      readonly kind: "beat";
      readonly beat: WorkflowBeat;
      readonly label: string;
      readonly helpers: ReadonlyArray<WorkflowBeat | WorkflowQuickSteps>;
    }
  | {
      readonly kind: "quick";
      readonly node: Extract<WorkflowTreeNode, { readonly kind: "quick" }>;
    }
  | {
      readonly kind: "group";
      readonly node: Extract<WorkflowTreeNode, { readonly kind: "section" | "fork" | "loop" }>;
    };

function collectInspectableKeys(nodes: ReadonlyArray<WorkflowTreeNode>): ReadonlyArray<string> {
  const keys: Array<string> = [];
  const walk = (list: ReadonlyArray<WorkflowTreeNode>) => {
    for (const treeNode of list) {
      switch (treeNode.kind) {
        case "step":
          keys.push(`step:${treeNode.beat.name}`);
          break;
        case "quick":
          keys.push(treeNode.key);
          break;
        case "fork":
          for (const lane of treeNode.lanes) keys.push(`step:${lane.primary.name}`);
          break;
        case "section":
          walk(treeNode.children);
          break;
        case "loop":
          walk(treeNode.iterations);
          break;
        case "cycle":
          for (const round of treeNode.rounds) {
            walk(round.nodes.filter((cell): cell is WorkflowTreeNode => cell !== null));
          }
          break;
      }
    }
  };
  walk(nodes);
  return keys;
}

function findInspectedTarget(
  nodes: ReadonlyArray<WorkflowTreeNode>,
  key: string,
): InspectedTarget | null {
  for (const treeNode of nodes) {
    switch (treeNode.kind) {
      case "step":
        if (`step:${treeNode.beat.name}` === key) {
          return {
            kind: "beat",
            beat: treeNode.beat,
            label: treeNode.label,
            helpers: treeNode.helpers,
          };
        }
        break;
      case "quick":
        if (treeNode.key === key) {
          return { kind: "quick", node: treeNode };
        }
        break;
      case "fork":
        if (treeNode.key === key) {
          return { kind: "group", node: treeNode };
        }
        for (const lane of treeNode.lanes) {
          if (`step:${lane.primary.name}` === key) {
            return {
              kind: "beat",
              beat: lane.primary,
              label: lane.label,
              helpers: lane.helpers,
            };
          }
        }
        break;
      case "section": {
        if (treeNode.key === key) {
          return { kind: "group", node: treeNode };
        }
        const found = findInspectedTarget(treeNode.children, key);
        if (found !== null) return found;
        break;
      }
      case "loop": {
        if (treeNode.key === key) {
          return { kind: "group", node: treeNode };
        }
        const found = findInspectedTarget(treeNode.iterations, key);
        if (found !== null) return found;
        break;
      }
      case "cycle":
        for (const round of treeNode.rounds) {
          const found = findInspectedTarget(
            round.nodes.filter((cell): cell is WorkflowTreeNode => cell !== null),
            key,
          );
          if (found !== null) return found;
        }
        break;
    }
  }
  return null;
}

/** Generic default right-pane Focus view when no specific record is selected on desktop. */
function WorkflowFocusPane({
  environmentId,
  node,
  ask,
  held,
  ended,
  headline,
  beforeBeat,
  pausedAt,
  rawResult,
  resultValue,
  jumps,
  references,
  isShown,
  renderBeatDetail,
  onJump,
  onOpenThread,
  onOpenReference,
}: {
  readonly environmentId: EnvironmentId;
  readonly node: WorkflowRunNode;
  readonly ask: WorkflowRunFeedAsk | null;
  readonly held: boolean;
  readonly ended: boolean;
  readonly headline: string;
  readonly beforeBeat: WorkflowBeat | null;
  readonly pausedAt: WorkflowBeat | null;
  readonly rawResult: unknown;
  readonly resultValue: WorkflowValue | null;
  readonly jumps: ReadonlyArray<WorkflowJumpTarget>;
  readonly references: ReadonlyArray<WorkflowRunReference>;
  readonly isShown: (reference: WorkflowRunSubject) => boolean;
  readonly renderBeatDetail: (beat: WorkflowBeat) => ReactNode;
  readonly onJump: (target: WorkflowJumpTarget) => void;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
  readonly onOpenReference: (reference: WorkflowRunSubject, opener: HTMLButtonElement) => void;
}) {
  const gt = useGT();
  const [showRawResult, setShowRawResult] = useState(false);
  const formatPool = (pool: string) => gt`Waited for ${{ pool }}`;
  const showingStructuredResult = ask === null && !held && ended && resultValue !== null;
  const focusTitle =
    ask !== null
      ? ask.kindLabel
      : held
        ? gt({ context: "a workflow run is paused" })`Paused`
        : ended
          ? gt({ context: "what a workflow run ended with" })`Result`
          : gt({ context: "active steps in the focus pane" })`Active now`;

  return (
    <section role="region" aria-label={gt`Run focus`} className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-4 py-2.5">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-medium text-foreground">{focusTitle}</h3>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {gt`Click any step or matrix cell to inspect it here.`}
          </p>
        </div>
        {showingStructuredResult && canToggleRawJson(resultValue) ? (
          <RawJsonToggle
            open={showRawResult}
            onToggle={() => setShowRawResult((current) => !current)}
          />
        ) : null}
      </header>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
        {ask !== null ? (
          beforeBeat !== null ? (
            <div className="space-y-2">
              <h4 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                <T>Latest step before question</T>
              </h4>
              <p className="text-sm font-medium text-foreground">
                {cleanStepName(beforeBeat.name, formatPool)}
              </p>
              {renderBeatDetail(beforeBeat)}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>Waiting on your answer below.</T>
            </p>
          )
        ) : held && pausedAt !== null ? (
          <div className="space-y-2">
            <p className="text-sm font-medium text-destructive">
              {cleanStepName(pausedAt.name, formatPool)}
            </p>
            {renderBeatDetail(pausedAt)}
          </div>
        ) : showingStructuredResult ? (
          showRawResult ? (
            <RawJsonBlock raw={rawResult} />
          ) : (
            <WorkflowValueView
              value={resultValue}
              environmentId={environmentId}
              title={headline}
              onOpenThread={onOpenThread}
            />
          )
        ) : jumps.length > 0 ? (
          <ul className="space-y-1.5">
            {jumps.map((jump) => {
              const cleaned = cleanStepName(jump.beatName, formatPool);
              const dotClass =
                jump.category === "asking"
                  ? "bg-warning"
                  : jump.category === "failed"
                    ? "bg-destructive"
                    : "bg-info";
              return (
                <li key={jump.key}>
                  <button
                    type="button"
                    onClick={() => onJump(jump)}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg border border-border/60 bg-card/40 px-3 py-2 text-left text-xs transition-colors hover:bg-accent/55 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                  >
                    <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                      {cleaned}
                    </span>
                    <ChevronRightIcon
                      aria-hidden
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">
            {ended
              ? rawResult !== null && rawResult !== undefined
                ? formatRawJson(rawResult)
                : gt`Run finished with no structured result.`
              : (node.run.detail ?? gt`No active steps right now.`)}
          </p>
        )}
        {references.length > 0 ? (
          <div className="border-t border-border/50 pt-4">
            <h4 className="mb-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
              <T context="the issues, pull requests and threads a workflow run touched">Touched</T>
            </h4>
            <ul className="flex flex-wrap gap-1.5">
              {references.map((reference) => (
                <li key={`${reference.kind}:${reference.key}`} className="min-w-0">
                  <WorkflowReferenceChip
                    reference={reference}
                    open={isShown(reference)}
                    onOpen={(opener) => onOpenReference(reference, opener)}
                  />
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** Persistent desktop right inspector: standard thread Chat or structured Output/Details for any record. */
function WorkflowRecordInspector({
  environmentId,
  inspectedKey,
  inspectableKeys,
  tree,
  node,
  runStartMs,
  endWord,
  agentTabPref,
  onAgentTabPref,
  renderBeatDetail,
  renderQuickDetail,
  renderMetaDetail,
  onSelectKey,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly inspectedKey: string;
  readonly inspectableKeys: ReadonlyArray<string>;
  readonly tree: WorkflowRunTree;
  readonly node: WorkflowRunNode;
  readonly runStartMs: number;
  readonly endWord: string;
  readonly agentTabPref: "output" | "chat" | null;
  readonly onAgentTabPref: (next: "output" | "chat") => void;
  readonly renderBeatDetail: (
    beat: WorkflowBeat,
    helpers?: ReadonlyArray<WorkflowBeat | WorkflowQuickSteps>,
  ) => ReactNode;
  readonly renderQuickDetail: (row: WorkflowQuickSteps) => ReactNode;
  readonly renderMetaDetail: (key: "pause" | "end") => ReactNode;
  readonly onSelectKey: (key: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const formatPool = (pool: string) => gt`Waited for ${{ pool }}`;
  const target = findInspectedTarget(tree.nodes, inspectedKey);
  const beatThread =
    target?.kind === "beat" && target.beat.kind === "agent" ? target.beat.thread : null;
  const isRunningAgent =
    target?.kind === "beat" && target.beat.kind === "agent" && target.beat.status === "running";
  // Completed agents default to Output; running agents default to standard Chat; user choice persists.
  const view: "output" | "chat" =
    beatThread === null ? "output" : (agentTabPref ?? (isRunningAgent ? "chat" : "output"));
  const currentIdx = inspectableKeys.indexOf(inspectedKey);
  const prevKey = currentIdx > 0 ? inspectableKeys[currentIdx - 1]! : null;
  const nextKey =
    currentIdx >= 0 && currentIdx < inspectableKeys.length - 1
      ? inspectableKeys[currentIdx + 1]!
      : null;

  let title = "";
  let subtitle: ReactNode = null;
  let body: ReactNode = null;

  if (inspectedKey === "pause") {
    title = gt({ context: "a workflow run is paused" })`Paused`;
    body = renderMetaDetail("pause") ?? (
      <p className="text-xs text-muted-foreground">
        <T>No additional details recorded.</T>
      </p>
    );
  } else if (inspectedKey === "end") {
    title = endWord;
    body = renderMetaDetail("end") ?? (
      <p className="text-xs text-muted-foreground">
        <T>No additional details recorded.</T>
      </p>
    );
  } else if (target?.kind === "group") {
    const groupNode = target.node;
    title = groupNode.kind === "fork" ? forkFallbackLabel(groupNode, gt) : groupNode.label;
    subtitle = (
      <span className="inline-flex flex-wrap items-center gap-x-1.5 tabular-nums">
        <span>{workflowTreeSummaryLine(groupNode.summary, m, locale) || gt`Group`}</span>
        <span>·</span>
        <LiveDuration
          startMs={groupNode.summary.startMs}
          endMs={groupNode.summary.endMs}
          live={groupNode.summary.runningCount > 0}
        />
      </span>
    );
    const groupChildren =
      groupNode.kind === "fork"
        ? groupNode.lanes.map((lane) => ({
            key: `step:${lane.primary.name}`,
            label:
              lane.primary.childRun !== null
                ? cleanRunTitle(lane.primary.childRun.title, lane.primary.childRun.workflow)
                : cleanStepName(lane.label, formatPool),
            status: lane.primary.status,
            startMs: lane.primary.startMs,
            endMs: lane.primary.endMs,
          }))
        : (groupNode.kind === "section" ? groupNode.children : groupNode.iterations).map(
            (child) => ({
              key: child.kind === "step" ? `step:${child.beat.name}` : child.key,
              label:
                child.kind === "step"
                  ? cleanStepName(child.label, formatPool)
                  : child.kind === "quick"
                    ? child.stepLabels.map((s) => cleanStepName(s, formatPool)).join(" · ")
                    : child.kind === "fork"
                      ? forkFallbackLabel(child, gt)
                      : child.kind === "cycle"
                        ? gt`Rounds ${{ first: child.firstNumber }}–${{ last: child.lastNumber }}`
                        : child.label,
              status:
                child.kind === "step"
                  ? child.beat.status
                  : child.kind === "quick"
                    ? ("completed" as const)
                    : child.summary.failedCount > 0
                      ? ("failed" as const)
                      : child.summary.runningCount > 0
                        ? ("running" as const)
                        : ("completed" as const),
              startMs:
                child.kind === "step"
                  ? child.beat.startMs
                  : child.kind === "quick"
                    ? child.row.startMs
                    : child.summary.startMs,
              endMs:
                child.kind === "step"
                  ? child.beat.endMs
                  : child.kind === "quick"
                    ? child.row.endMs
                    : child.summary.endMs,
            }),
          );
    body = (
      <div className="space-y-4">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 border-b border-border/50 pb-3 text-xs">
          <dt className="text-muted-foreground">
            <T>Offset</T>
          </dt>
          <dd className="font-mono text-foreground/85 tabular-nums">
            {`${formatRunOffset(groupNode.summary.startMs - runStartMs)} → ${formatRunOffset(groupNode.summary.endMs - runStartMs)}`}
          </dd>
          <dt className="text-muted-foreground">
            <T>Clock</T>
          </dt>
          <dd className="font-mono text-muted-foreground tabular-nums">
            {`${formatClockWithSeconds(groupNode.summary.startMs, locale)} – ${formatClockWithSeconds(groupNode.summary.endMs, locale)}`}
          </dd>
        </dl>
        <ul className="space-y-1.5">
          {groupChildren.map((item) => (
            <li key={item.key}>
              <button
                type="button"
                onClick={() => onSelectKey(item.key)}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg border border-border/60 bg-card/40 px-3 py-2 text-left text-xs transition-colors hover:bg-accent/55 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
              >
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    item.status === "failed"
                      ? "bg-destructive"
                      : item.status === "running"
                        ? "bg-info"
                        : "bg-muted-foreground/45",
                  )}
                />
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {item.label}
                </span>
                <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                  <LiveDuration
                    startMs={item.startMs}
                    endMs={item.endMs}
                    live={item.status === "running"}
                  />
                </span>
                <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            </li>
          ))}
        </ul>
      </div>
    );
  } else if (target?.kind === "quick") {
    const names = target.node.stepLabels.map((label) => cleanStepName(label, formatPool));
    title =
      names.length <= 2
        ? names.join(" · ")
        : gt`${{ names: names.slice(0, 2).join(" · ") }} and ${{ count: names.length - 2 }} more`;
    subtitle = (
      <span className="tabular-nums">
        {workflowStepTime(Math.max(0, target.node.row.endMs - target.node.row.startMs), m, locale)}
      </span>
    );
    body = renderQuickDetail(target.node.row);
  } else if (target?.kind === "beat") {
    const { beat, label, helpers } = target;
    title =
      beat.childRun !== null
        ? cleanRunTitle(beat.childRun.title, beat.childRun.workflow)
        : cleanStepName(label, formatPool);
    const statusLabel =
      beat.status === "running"
        ? gt`Running`
        : beat.status === "failed"
          ? gt`Failed`
          : gt`Completed`;
    const kindLabel =
      beat.kind === "agent"
        ? gt`Agent`
        : beat.kind === "ask"
          ? gt`Question`
          : beat.kind === "sleep"
            ? gt`Sleep`
            : beat.kind === "wait"
              ? gt`Wait`
              : beat.kind === "queue"
                ? gt`Queue`
                : beat.kind === "run"
                  ? gt`Sub-run`
                  : gt`Step`;
    subtitle = (
      <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 tabular-nums">
        <span>{kindLabel}</span>
        <span>·</span>
        <span>{statusLabel}</span>
        <span>·</span>
        <LiveDuration startMs={beat.startMs} endMs={beat.endMs} live={beat.status === "running"} />
        {beat.attempts > 1 ? (
          <>
            <span>·</span>
            <span>{nthTry(beat.attempts, m)}</span>
          </>
        ) : null}
      </span>
    );
    const rawStepName = cleanStepName(beat.name, formatPool);
    const beatDetails = renderBeatDetail(beat, helpers);
    body = (
      <div className="space-y-4">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 border-b border-border/50 pb-3 text-xs">
          {rawStepName !== title ? (
            <>
              <dt className="text-muted-foreground">
                <T>Path</T>
              </dt>
              <dd className="min-w-0 font-mono break-words text-foreground/85">{rawStepName}</dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">
            <T>Offset</T>
          </dt>
          <dd className="font-mono text-foreground/85 tabular-nums">
            {beat.status === "running"
              ? formatRunOffset(beat.startMs - runStartMs)
              : `${formatRunOffset(beat.startMs - runStartMs)} → ${formatRunOffset(beat.endMs - runStartMs)}`}
          </dd>
          <dt className="text-muted-foreground">
            <T>Clock</T>
          </dt>
          <dd className="font-mono text-muted-foreground tabular-nums">
            {beat.status === "running"
              ? formatClockWithSeconds(beat.startMs, locale)
              : `${formatClockWithSeconds(beat.startMs, locale)} – ${formatClockWithSeconds(beat.endMs, locale)}`}
          </dd>
        </dl>
        {beatDetails}
      </div>
    );
  } else {
    title = node.run.title;
    body = (
      <p className="text-xs text-muted-foreground">
        <T>This step is no longer in the timeline.</T>
      </p>
    );
  }

  const showChat = beatThread !== null && view === "chat";
  const threadEnvId =
    beatThread?.environmentId == null
      ? environmentId
      : EnvironmentId.make(beatThread.environmentId);

  return (
    <section role="region" aria-label={gt`Record details`} className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-4 py-2.5">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-medium text-foreground">{title}</h3>
          {subtitle === null ? null : (
            <div className="mt-0.5 truncate text-xs text-muted-foreground">{subtitle}</div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {inspectableKeys.length > 1 ? (
            <div className="inline-flex items-center">
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={prevKey === null}
                aria-label={gt`Previous record`}
                onClick={() => prevKey !== null && onSelectKey(prevKey)}
              >
                <ArrowUpIcon aria-hidden />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={nextKey === null}
                aria-label={gt`Next record`}
                onClick={() => nextKey !== null && onSelectKey(nextKey)}
              >
                <ArrowDownIcon aria-hidden />
              </Button>
            </div>
          ) : null}
          {beatThread === null ? null : (
            <div
              role="group"
              aria-label={gt`Inspector view`}
              className="inline-flex items-center rounded-md border border-border/60 p-0.5 text-xs"
            >
              <button
                type="button"
                aria-pressed={view === "output"}
                onClick={() => onAgentTabPref("output")}
                className={cn(
                  "cursor-pointer rounded-xs px-2 py-0.5 transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                  view === "output"
                    ? "bg-accent font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <T>Output</T>
              </button>
              <button
                type="button"
                aria-pressed={view === "chat"}
                onClick={() => onAgentTabPref("chat")}
                className={cn(
                  "cursor-pointer rounded-xs px-2 py-0.5 transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                  view === "chat"
                    ? "bg-accent font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <T>Chat</T>
              </button>
            </div>
          )}
          <Button size="icon-xs" variant="ghost" aria-label={gt`Close details`} onClick={onClose}>
            <XIcon aria-hidden />
          </Button>
        </div>
      </header>
      {showChat ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Renders the standard thread & subagent chat verbatim. */}
          <WorkflowThreadPane
            key={beatThread.threadId}
            viaEnvironmentId={environmentId}
            threadRef={scopeThreadRef(threadEnvId, ThreadId.make(beatThread.threadId))}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{body}</div>
      )}
    </section>
  );
}

/** Workflow-agnostic label for an unlabeled parallel fork derived purely from its lane kinds/invoked workflow. */
function forkFallbackLabel(fork: WorkflowTreeForkNode, gt: ReturnType<typeof useGT>): string {
  if (fork.label !== null) return fork.label;
  const count = fork.lanes.length;
  const childWorkflows = new Set(
    fork.lanes
      .map((lane) => lane.primary.childRun?.workflow ?? null)
      .filter((wf): wf is string => wf !== null),
  );
  if (childWorkflows.size === 1 && fork.lanes.every((lane) => lane.primary.childRun !== null)) {
    const [wf] = childWorkflows;
    return `${wf} ×${count}`;
  }
  if (fork.lanes.every((lane) => lane.primary.kind === "agent")) {
    return gt`${{ count }} agents in parallel`;
  }
  return gt`Parallel ×${{ count }}`;
}

/**
 * The run as it went, organized into collapsible path sections, compressed loops, and parallel
 * branch lanes. Finished past sections fold into one summary line while active paths stay open.
 */
function WorkflowTimeline({
  environmentId,
  tree,
  node,
  references,
  nowMs,
  isOpen,
  onToggle,
  inspectedKey = null,
  onInspectKey,
  onJump,
  renderBeatDetail,
  renderQuickDetail,
  renderMetaDetail,
  shownThread,
  onOpenThread,
  loose,
  paused,
  asking,
  end,
  openedAtMs,
}: {
  readonly environmentId: EnvironmentId;
  readonly tree: WorkflowRunTree;
  readonly node: WorkflowRunNode;
  readonly references: ReadonlyArray<WorkflowRunReference>;
  readonly nowMs: number;
  readonly isOpen: (key: string, defaultOpen?: boolean) => boolean;
  readonly onToggle: (key: string, defaultOpen?: boolean) => void;
  readonly inspectedKey?: string | null | undefined;
  readonly onInspectKey?: ((key: string) => void) | undefined;
  readonly onJump: (target: WorkflowJumpTarget) => void;
  readonly renderBeatDetail: (
    beat: WorkflowBeat,
    helpers?: ReadonlyArray<WorkflowBeat | WorkflowQuickSteps>,
  ) => ReactNode;
  readonly renderQuickDetail: (row: WorkflowQuickSteps) => ReactNode;
  readonly renderMetaDetail: (key: "pause" | "end") => ReactNode;
  readonly shownThread: { readonly thread: string; readonly env?: string } | null;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
  /** Questions whose step is not in the list yet. */
  readonly loose: ReadonlyArray<WorkflowQuestion>;
  /** The run is paused, and not at a step that failed. */
  readonly paused: boolean;
  /** True while the run is paused waiting on a person's ask. */
  readonly asking: boolean;
  /** How the run ended, once it has. */
  readonly end: string | null;
  /** When this run was opened here: only what changes after that arrives with motion. */
  readonly openedAtMs: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const completed = node.run.status === "completed";
  const formatPool = (pool: string) => gt`Waited for ${{ pool }}`;

  const groupVerb = (
    summary: WorkflowTreeSummary,
  ): {
    readonly verb: string | null;
    readonly tone: keyof typeof VERB_TONE;
  } => {
    if (summary.askingCount > 0) {
      return {
        verb: gt`${plural(
          { count: summary.askingCount },
          {
            one: gtPart`${{ count: summary.askingCount }} ask`,
            other: gtPart`${{ count: summary.askingCount }} asks`,
          },
        )}`,
        tone: "input",
      };
    }
    if (summary.workingCount > 0) {
      return { verb: gt`${{ count: summary.workingCount }} running`, tone: "working" };
    }
    if (summary.runningCount > 0) {
      return { verb: gt`waiting`, tone: "quiet" };
    }
    if (summary.failedCount > 0) {
      return { verb: gt`${{ count: summary.failedCount }} failed`, tone: "failed" };
    }
    return { verb: null, tone: "working" };
  };

  const groupDuration = (summary: WorkflowTreeSummary) => (
    <LiveDuration startMs={summary.startMs} endMs={summary.endMs} live={summary.runningCount > 0} />
  );

  const inspectOnRight = onInspectKey !== undefined;
  const renderBeat = (
    beat: WorkflowBeat,
    displayName: string,
    helpers: ReadonlyArray<WorkflowBeat | WorkflowQuickSteps>,
    milestone: boolean,
    sub = false,
  ) => {
    const key = `step:${beat.name}`;
    const selected = inspectOnRight && inspectedKey === key;
    const open = inspectOnRight ? selected : isOpen(key, false);
    const expandable =
      inspectOnRight ||
      helpers.length > 0 ||
      stepHasMeaningfulDetails(
        beat,
        references.length > 1 ? workflowStepReferences(references, beat.name).length : 0,
      );
    const content = !inspectOnRight && open ? renderBeatDetail(beat, helpers) : null;
    return (
      <>
        <WorkflowBeatRow
          environmentId={environmentId}
          beat={beat}
          displayName={
            beat.childRun !== null
              ? cleanRunTitle(beat.childRun.title, beat.childRun.workflow)
              : cleanStepName(displayName, formatPool)
          }
          expandable={expandable}
          selected={selected}
          showChevron={!inspectOnRight}
          muted={!milestone && beat.status === "completed"}
          child={node.children.find((child) => child.run.runId === beat.childRun?.runId) ?? null}
          asks={node.questions.some((asked) => asked.name === beat.name)}
          nowMs={nowMs}
          expanded={open}
          onPick={() => (inspectOnRight ? onInspectKey(key) : onToggle(key, false))}
          threadShown={
            beat.thread !== null &&
            shownThread !== null &&
            beat.thread.threadId === shownThread.thread &&
            (beat.thread.environmentId ?? undefined) === shownThread.env
          }
          onOpenThread={onOpenThread}
          sub={sub}
          openedAtMs={openedAtMs}
          timelineKey={key}
        />
        {content === null ? null : <div className="ms-7 pt-1 pb-3">{content}</div>}
      </>
    );
  };

  const forkWaitFootnotes = (fork: WorkflowTreeForkNode): ReadonlyArray<string> =>
    fork.waits.map((wait) =>
      wait.running
        ? gt`Capacity wait · queued for ${{ pool: wait.pool }}`
        : wait.beats.length > 1
          ? gt`Capacity wait · up to ${{ duration: workflowStepTime(wait.durationMs, m, locale) }} for ${{ pool: wait.pool }}`
          : gt`Capacity wait · ${{ duration: workflowStepTime(wait.durationMs, m, locale) }} for ${{ pool: wait.pool }}`,
    );

  const renderNode = (treeNode: WorkflowTreeNode): { readonly body: ReactNode } => {
    switch (treeNode.kind) {
      case "step":
        return {
          body: renderBeat(treeNode.beat, treeNode.label, treeNode.helpers, treeNode.milestone),
        };
      case "quick": {
        const selected = inspectOnRight && inspectedKey === treeNode.key;
        const open = inspectOnRight ? selected : isOpen(treeNode.key, false);
        const names = treeNode.stepLabels.map((label) => cleanStepName(label, formatPool));
        const shownNames = names
          .slice(0, 2)
          .map((stepName, index) =>
            index === 0 ? stepName : relativeStepName(stepName, names[index - 1]!, formatPool),
          );
        const content = !inspectOnRight && open ? renderQuickDetail(treeNode.row) : null;
        return {
          body: (
            <>
              <TimelineRow
                tone="done"
                enters={false}
                draw={treeNode.row.endMs > openedAtMs}
                muted
                selected={selected}
                showChevron={!inspectOnRight}
                name={
                  names.length <= 2
                    ? shownNames.join(" · ")
                    : gt`${{ names: shownNames.join(" · ") }} and ${{ count: names.length - 2 }} more`
                }
                duration={workflowStepTime(
                  Math.max(0, treeNode.row.endMs - treeNode.row.startMs),
                  m,
                  locale,
                )}
                expanded={open}
                onPick={() =>
                  inspectOnRight ? onInspectKey(treeNode.key) : onToggle(treeNode.key, false)
                }
                timelineKey={treeNode.key}
              />
              {content === null ? null : <div className="ms-7 pt-1 pb-3">{content}</div>}
            </>
          ),
        };
      }
      case "fork": {
        const open = isOpen(treeNode.key, treeNode.defaultOpen);
        const verb = groupVerb(treeNode.summary);
        const label = forkFallbackLabel(treeNode, gt);
        const waitNotes = forkWaitFootnotes(treeNode);
        return {
          body: (
            <>
              <TimelineRow
                tone={summaryTone(treeNode.summary)}
                enters={treeNode.summary.startMs > openedAtMs}
                draw={treeNode.summary.runningCount === 0 && treeNode.summary.endMs > openedAtMs}
                group
                name={label}
                aside={open ? null : workflowTreeSummaryLine(treeNode.summary, m, locale) || null}
                verb={verb.verb}
                verbTone={verb.tone}
                duration={groupDuration(treeNode.summary)}
                expanded={open}
                expandable
                alwaysShowChevron
                onPick={() => onToggle(treeNode.key, treeNode.defaultOpen)}
                timelineKey={treeNode.key}
              />
              {open ? (
                <div className="ms-[9.5px] border-s-2 border-border/80 ps-4 pt-0.5 pb-1.5">
                  <ol className="space-y-0.5">
                    {treeNode.lanes.map((lane) => (
                      <li key={lane.key} className="relative">
                        {renderBeat(lane.primary, lane.label, lane.helpers, lane.milestone, true)}
                      </li>
                    ))}
                  </ol>
                  {waitNotes.length === 0 ? null : (
                    <p className="mt-1 ps-1 text-xs text-muted-foreground">
                      {waitNotes.join(" · ")}
                    </p>
                  )}
                </div>
              ) : null}
            </>
          ),
        };
      }
      case "section": {
        const open = isOpen(treeNode.key, treeNode.defaultOpen);
        const verb = groupVerb(treeNode.summary);
        return {
          body: (
            <>
              <TimelineRow
                tone={summaryTone(treeNode.summary)}
                enters={treeNode.summary.startMs > openedAtMs}
                draw={treeNode.summary.runningCount === 0 && treeNode.summary.endMs > openedAtMs}
                group
                name={treeNode.label}
                aside={open ? null : workflowTreeSummaryLine(treeNode.summary, m, locale) || null}
                verb={verb.verb}
                verbTone={verb.tone}
                duration={groupDuration(treeNode.summary)}
                expanded={open}
                expandable
                alwaysShowChevron
                onPick={() => onToggle(treeNode.key, treeNode.defaultOpen)}
                timelineKey={treeNode.key}
              />
              {open ? (
                <div className="ms-[9.5px] border-s border-border/60 ps-4 pb-1">
                  {renderList(treeNode.children)}
                </div>
              ) : null}
            </>
          ),
        };
      }
      case "loop": {
        const open = isOpen(treeNode.key, treeNode.defaultOpen);
        const verb = groupVerb(treeNode.summary);
        return {
          body: (
            <>
              <TimelineRow
                tone={summaryTone(treeNode.summary)}
                enters={false}
                draw={false}
                group
                name={treeNode.label}
                aside={open ? null : workflowTreeSummaryLine(treeNode.summary, m, locale) || null}
                verb={verb.verb}
                verbTone={verb.tone}
                duration={groupDuration(treeNode.summary)}
                expanded={open}
                expandable
                alwaysShowChevron
                onPick={() => onToggle(treeNode.key, treeNode.defaultOpen)}
                timelineKey={treeNode.key}
              />
              {open ? (
                <div className="ms-[9.5px] border-s border-border/60 ps-4 pb-1">
                  {renderList(treeNode.iterations)}
                </div>
              ) : null}
            </>
          ),
        };
      }
      case "cycle": {
        const open = isOpen(treeNode.key, treeNode.defaultOpen);
        const verb = groupVerb(treeNode.summary);
        const label = gt`Rounds ${{ first: treeNode.firstNumber }}–${{ last: treeNode.lastNumber }}`;
        return {
          body: (
            <>
              <TimelineRow
                tone={summaryTone(treeNode.summary)}
                enters={false}
                draw={false}
                group
                name={label}
                aside={workflowTreeSummaryLine(treeNode.summary, m, locale) || null}
                verb={verb.verb}
                verbTone={verb.tone}
                duration={groupDuration(treeNode.summary)}
                expanded={open}
                expandable
                alwaysShowChevron
                onPick={() => onToggle(treeNode.key, treeNode.defaultOpen)}
                timelineKey={treeNode.key}
              />
              {open ? (
                <WorkflowCycleMatrix
                  cycle={treeNode}
                  inspectedKey={inspectedKey}
                  onInspectKey={onInspectKey}
                  renderCellDetail={(cellNode) => renderNode(cellNode).body}
                />
              ) : null}
            </>
          ),
        };
      }
    }
  };

  const renderList = (list: ReadonlyArray<WorkflowTreeNode>) => (
    <ol>
      {list.map((child, index) => {
        const rendered = renderNode(child);
        return (
          <li key={child.key} className="relative">
            <Rail first={index === 0} last={index === list.length - 1} />
            {rendered.body}
          </li>
        );
      })}
    </ol>
  );

  const items: Array<{ readonly key: string; readonly body: ReactNode }> = tree.nodes.map(
    (treeNode) => ({
      key: treeNode.key,
      body: renderNode(treeNode).body,
    }),
  );

  for (const asked of loose) {
    // Keyed like its step's row, which replaces it once the step arrives, so it does not arrive twice.
    items.push({
      key: asked.name,
      body: (
        <TimelineRow
          tone="input"
          enters={Date.parse(asked.askedAt) > openedAtMs}
          draw={false}
          name={asked.name}
          verb={gt({ context: "a workflow step waits on a person's answer" })`Asks you`}
          verbTone="input"
          expanded={false}
          onPick={() => onToggle(`question:${asked.name}`, false)}
          timelineKey={`question:${asked.name}`}
        />
      ),
    });
  }
  if (paused) {
    const selected = inspectOnRight && inspectedKey === "pause";
    const open = inspectOnRight ? selected : isOpen("pause", false);
    const content = !inspectOnRight && open ? renderMetaDetail("pause") : null;
    items.push({
      key: "pause",
      body: (
        <>
          <TimelineRow
            tone={isWorkflowRunHeld(node.run) ? "failed" : "quiet"}
            enters={false}
            draw={false}
            selected={selected}
            showChevron={!inspectOnRight}
            name={gt({ context: "a workflow run is paused" })`Paused`}
            aside={null}
            expanded={open}
            onPick={() => (inspectOnRight ? onInspectKey("pause") : onToggle("pause", false))}
            timelineKey="pause"
          />
          {content === null ? null : <div className="ms-7 pt-1 pb-3">{content}</div>}
        </>
      ),
    });
  }
  // A finished run needs no closing row: the header says so, and the last step is the end.
  if (end !== null && !completed) {
    const endedMs = Date.parse(node.run.endedAt ?? node.run.updatedAt);
    const selected = inspectOnRight && inspectedKey === "end";
    const open = inspectOnRight ? selected : isOpen("end", false);
    const content = !inspectOnRight && open ? renderMetaDetail("end") : null;
    items.push({
      key: "end",
      body: (
        <>
          <TimelineRow
            tone="ended"
            enters={endedMs > openedAtMs}
            draw={false}
            selected={selected}
            showChevron={!inspectOnRight}
            name={end}
            aside={node.run.detail}
            expanded={open}
            onPick={() => (inspectOnRight ? onInspectKey("end") : onToggle("end", false))}
            timelineKey="end"
          />
          {content === null ? null : <div className="ms-7 pt-1 pb-3">{content}</div>}
        </>
      ),
    });
  }
  const live = end === null && !asking;
  const onTimelineKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest("input, textarea, select, [contenteditable]")) return;
    const rowButton = target.closest<HTMLButtonElement>("button[data-timeline-row]");
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (rowButton === null) return;
      const rows = Array.from(
        event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-timeline-row]"),
      );
      const index = rows.indexOf(rowButton);
      if (index === -1) return;
      const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
      if (next !== undefined) {
        event.preventDefault();
        next.focus();
      }
      return;
    }
    if (event.key === "ArrowRight" && rowButton !== null) {
      if (rowButton.getAttribute("aria-expanded") === "false") {
        event.preventDefault();
        rowButton.click();
      }
      return;
    }
    if (event.key === "ArrowLeft" && rowButton !== null) {
      if (rowButton.getAttribute("aria-expanded") === "true") {
        event.preventDefault();
        rowButton.click();
      }
      return;
    }
    if (event.key === "o" && rowButton !== null) {
      const threadButton = rowButton
        .closest("[data-timeline-key]")
        ?.querySelector<HTMLButtonElement>("button[data-thread-action]");
      if (threadButton !== undefined && threadButton !== null) {
        event.preventDefault();
        threadButton.click();
      }
      return;
    }
    if (event.key === "." || event.key === "f" || event.key === "a") {
      const category = event.key === "." ? "running" : event.key === "f" ? "failed" : "asking";
      const match = tree.jumps.find((jump) => jump.category === category);
      if (match !== undefined) {
        event.preventDefault();
        onJump(match);
      }
    }
  };
  return (
    <nav aria-label={gt`Steps so far`} className="w-full" onKeyDown={onTimelineKeyDown}>
      <ol>
        {items.map((item, index) => (
          <li key={item.key} className="relative">
            <Rail first={index === 0} last={index === items.length - 1 && !live} />
            {item.body}
          </li>
        ))}
      </ol>
      {live ? (
        <div className="flex items-start gap-2.5">
          <span
            aria-hidden
            className="ms-[9.5px] block h-5 w-0 border-s border-dashed border-border"
          />
        </div>
      ) : null}
    </nav>
  );
}

function WorkflowBeatRow({
  environmentId,
  beat,
  displayName,
  expandable,
  selected = false,
  showChevron = true,
  muted = false,
  child,
  asks,
  nowMs,
  expanded,
  onPick,
  threadShown,
  onOpenThread,
  sub,
  openedAtMs,
  timelineKey,
}: {
  readonly environmentId: EnvironmentId;
  readonly beat: WorkflowBeat;
  readonly displayName: string;
  readonly expandable: boolean;
  readonly selected?: boolean;
  readonly showChevron?: boolean;
  readonly muted?: boolean;
  readonly child: WorkflowRunNode | null;
  /** A person's answer is what it waits for. */
  readonly asks: boolean;
  readonly nowMs: number;
  readonly expanded: boolean;
  readonly onPick: () => void;
  /** A sibling tab shows this step's thread now. */
  readonly threadShown: boolean;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
  readonly sub: boolean;
  readonly openedAtMs: number;
  readonly timelineKey?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const threadEnvironmentId =
    beat.thread?.environmentId == null
      ? environmentId
      : EnvironmentId.make(beat.thread.environmentId);
  const shell = useQuietThreadShell(
    beat.thread === null
      ? null
      : scopeThreadRef(threadEnvironmentId, ThreadId.make(beat.thread.threadId)),
  );
  const provider = useEnvironmentProviders()
    .get(threadEnvironmentId)
    ?.find((candidate) => candidate.instanceId === shell?.modelSelection.instanceId);
  const under = beat.status === "running";
  const failed = beat.status === "failed";
  const said = workflowAgentSummary(beat).said;
  const answer = beat.kind === "ask" ? workflowAnswer(beat.result) : null;
  const sessionId = useEnvironmentSessionId(environmentId);
  const wakes = beat.detail === null ? Number.NaN : Date.parse(beat.detail);
  // An agent's own approval or question needs a person as much as the workflow's does.
  const agentAsks =
    beat.kind === "agent" && under && shell !== null
      ? shell.hasPendingUserInput
        ? gt({ context: "a workflow step waits on a person's answer" })`Asks you`
        : shell.hasPendingApprovals
          ? gt`waits for your approval`
          : null
      : null;
  // A question waits on a person until its step ends, answered or not; the list of open
  // questions drops it a moment before the step reports done.
  const needsYou = (under && (asks || beat.kind === "ask")) || agentAsks !== null;
  const model = shell === null ? null : formatModelSlugName(shell.modelSelection.model);
  const verb: ReactNode = (() => {
    if (!under) return null;
    if (agentAsks !== null) return agentAsks;
    switch (beat.kind) {
      case "agent":
        return shell?.runtime?.status === "preparing" || shell?.runtime?.status === "starting"
          ? gt`starting`
          : gt`working`;
      case "ask":
        // Without its question it was just answered, and the step is about to say so.
        return asks
          ? gt({ context: "a workflow step waits on a person's answer" })`Asks you`
          : null;
      case "sleep":
        return <LiveSleepCountdown wakesMs={wakes} />;
      case "wait":
        return gt`waiting`;
      case "queue":
        return queuedText(beat, m);
      case "run":
        return child === null ? gt`running` : workflowRunNow(child, m, nowMs);
      case "step":
        return gt`running`;
    }
  })();
  const aside = (() => {
    if (failed) return workflowOneLine(beat.detail ?? gt`failed`);
    if (under) return null;
    switch (beat.kind) {
      case "agent":
        return said === null ? null : workflowOneLine(said);
      case "ask":
        if (answer !== null)
          return answer.answeredBy === null || isOwnWorkflowAnswer(answer, sessionId)
            ? gt`You said ${{ choice: answer.choice }}`
            : gt`${{ who: answer.answeredBy }} said ${{ choice: answer.choice }}`;
        const withdrawal = workflowWithdrawal(beat.result);
        return withdrawal === null
          ? gt`nobody answered`
          : gt`withdrawn by ${{ by: withdrawal.by }}`;
      case "sleep":
      case "wait":
      case "queue":
        return null;
      case "run":
        return child === null ? null : workflowRunNow(child, m, nowMs);
      case "step":
        return stepAsideSummary(beat.result);
    }
  })();

  // An invoked run that waits, such as on its own retry, reads as quietly as a wait here.
  const waits =
    beat.kind === "sleep" ||
    beat.kind === "wait" ||
    beat.kind === "queue" ||
    (beat.kind === "run" && child !== null && workflowRunState(child, m).tone === "quiet");

  return (
    <TimelineRow
      tone={failed ? "failed" : needsYou ? "input" : under ? (waits ? "quiet" : "working") : "done"}
      enters={beat.startMs > openedAtMs}
      draw={!under && beat.endMs > openedAtMs}
      lead={
        beat.kind === "agent" && provider !== undefined ? (
          <ProviderInstanceIcon
            driverKind={provider.driver}
            displayName={provider.displayName ?? provider.instanceId}
            accentColor={provider.accentColor}
            size="compact"
          />
        ) : beat.kind === "run" ? (
          <WorkflowChip name={beat.childRun?.workflow ?? beat.name} />
        ) : undefined
      }
      name={displayName}
      note={beat.kind === "agent" && (under || said === null) ? model : null}
      verb={verb}
      verbTone={needsYou ? "input" : waits ? "quiet" : "working"}
      aside={aside}
      {...(failed ? { asideTone: "failed" as const } : {})}
      duration={<LiveDuration startMs={beat.startMs} endMs={beat.endMs} live={under} />}
      action={
        beat.kind === "agent" && beat.thread !== null ? (
          <WorkflowThreadAction
            environmentId={environmentId}
            thread={beat.thread}
            live={under}
            open={threadShown}
            expanded={expanded}
            onOpenThread={onOpenThread}
          />
        ) : null
      }
      expanded={expanded}
      selected={selected}
      showChevron={showChevron}
      expandable={expandable}
      muted={muted}
      onPick={onPick}
      sub={sub}
      timelineKey={timelineKey}
    />
  );
}

function FeedCard({ label, children }: { readonly label?: string; readonly children: ReactNode }) {
  return (
    <section aria-label={label} className="min-w-0">
      {children}
    </section>
  );
}

/** What an open step adds under its row, which already names it: a mark, a line, its action. */
function CardHead({
  mark,
  sub,
  action,
}: {
  readonly mark: ReactNode;
  readonly sub?: ReactNode;
  readonly action?: ReactNode;
}) {
  const hasSub = sub !== undefined && sub !== null && sub !== "";
  const hasAction = action !== undefined && action !== null;
  if (!hasSub && !hasAction) return null;
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      {mark === null || mark === undefined ? null : (
        <span className="grid shrink-0 place-items-center">{mark}</span>
      )}
      <div className="min-w-0 flex-1 break-words">{hasSub ? sub : null}</div>
      {hasAction ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
}

const isCompactListItem = (value: WorkflowValue): boolean =>
  value.kind === "text" ||
  value.kind === "number" ||
  value.kind === "boolean" ||
  value.kind === "id" ||
  value.kind === "time" ||
  value.kind === "empty";

function isInlineWorkflowValue(value: WorkflowValue): boolean {
  switch (value.kind) {
    case "text":
    case "number":
    case "boolean":
    case "link":
    case "thread":
    case "time":
    case "id":
    case "empty":
      return true;
    case "list":
      return (
        value.more === 0 &&
        value.items.length <= 6 &&
        value.items.every(isCompactListItem) &&
        value.items.map(workflowValueText).join(", ").length < 80
      );
    case "prose":
    case "html":
    case "table":
    case "group":
      return false;
  }
}

const canToggleRawJson = (value: WorkflowValue | null): boolean =>
  value !== null && (value.kind === "group" || value.kind === "list" || value.kind === "table");

function withUniqueKeys<T>(
  items: ReadonlyArray<T>,
  keyOf: (item: T) => string,
): ReadonlyArray<{ readonly key: string; readonly item: T }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = keyOf(item);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: count === 1 ? base : `${base}#${count}`, item };
  });
}

function truncateMiddleId(text: string): string {
  if (text.length <= 16) return text;
  return `${text.slice(0, 8)}…${text.slice(-6)}`;
}

function formatAbsoluteTimestamp(
  iso: string,
  dateOnly: boolean,
  locale: string | undefined,
): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Intl.DateTimeFormat(
    locale,
    dateOnly ? { dateStyle: "medium" } : { dateStyle: "medium", timeStyle: "short" },
  ).format(new Date(ms));
}

function formatTimelineTimestamp(
  iso: string,
  dateOnly: boolean,
  locale: string | undefined,
): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Intl.DateTimeFormat(
    locale,
    dateOnly
      ? { month: "short", day: "numeric", year: "numeric" }
      : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false },
  ).format(new Date(ms));
}

function formatRawJson(raw: unknown): string {
  let target = raw;
  if (typeof target === "string") {
    const trimmed = target.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        target = JSON.parse(trimmed);
      } catch {
        // Keep the raw string when it is not valid JSON.
      }
    }
  }
  try {
    return JSON.stringify(target, null, 2) ?? String(target);
  } catch {
    return String(target);
  }
}

function RawJsonToggle({
  open,
  onToggle,
}: {
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <Button size="compact" variant="ghost" aria-pressed={open} onClick={onToggle}>
      {gt({ context: "toggle raw JSON view of a workflow result" })`JSON`}
    </Button>
  );
}

function RawJsonBlock({ raw }: { readonly raw: unknown }) {
  return (
    <pre className="mt-2 max-h-96 overflow-auto rounded-md bg-muted/40 p-3 font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap text-muted-foreground">
      {formatRawJson(raw)}
    </pre>
  );
}

function WorkflowRunResultSection({
  raw,
  value,
  environmentId,
  title,
  onOpenThread,
}: {
  readonly raw: unknown;
  readonly value: WorkflowValue;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
}) {
  const gt = useGT();
  const [showJson, setShowJson] = useState(false);
  return (
    <section aria-label={gt`Result`} className="mt-5 border-t pt-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">
          <T context="what a workflow run ended with">Result</T>
        </h3>
        {canToggleRawJson(value) ? (
          <RawJsonToggle open={showJson} onToggle={() => setShowJson((open) => !open)} />
        ) : null}
      </div>
      {showJson ? (
        <RawJsonBlock raw={raw} />
      ) : (
        <div className="mt-2">
          <WorkflowValueView
            value={value}
            environmentId={environmentId}
            title={title}
            onOpenThread={onOpenThread}
          />
        </div>
      )}
    </section>
  );
}

function FieldLabel({ field }: { readonly field: WorkflowField }) {
  const label = <dt className="truncate text-xs text-muted-foreground">{field.label}</dt>;
  if (field.label === field.key) return label;
  return <SharedTooltipTrigger label={field.key} render={label} />;
}

function CopyIdValue({ text }: { readonly text: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <SharedTooltipTrigger
      label={isCopied ? gt`Copied` : text}
      render={
        <button
          type="button"
          className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-sm font-mono text-xs text-foreground/85 transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
          onClick={() => copyToClipboard(text, undefined)}
        >
          <span className="truncate">{truncateMiddleId(text)}</span>
          {isCopied ? (
            <span className="inline-flex items-center gap-0.5 font-sans text-xs text-muted-foreground">
              <CheckIcon aria-hidden className="size-3 text-success-foreground" />
              {gt`Copied`}
            </span>
          ) : null}
        </button>
      }
    />
  );
}

function WorkflowResultThreadLink({
  environmentId,
  thread,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly thread: WorkflowThreadTarget;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
}) {
  const gt = useGT();
  const threadEnvironmentId =
    thread.environmentId == null ? environmentId : EnvironmentId.make(thread.environmentId);
  const threadOpen = useWorkflowThreadOpen(environmentId, threadEnvironmentId);
  if (threadOpen.open === "unavailable") {
    return (
      <span className="truncate text-xs text-muted-foreground">
        <T>
          Thread on <Var>{threadEnvironmentId}</Var>
        </T>
      </span>
    );
  }
  return (
    <button
      type="button"
      className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-sm text-info-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
      onClick={() => onOpenThread(thread)}
    >
      <BotIcon aria-hidden className="size-3.5 shrink-0" />
      <span>{gt`Open thread`}</span>
    </button>
  );
}

function InlineWorkflowValue({
  value,
  environmentId,
  onOpenThread,
}: {
  readonly value: WorkflowValue;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  switch (value.kind) {
    case "text":
      return <span className="break-words text-foreground">{value.text}</span>;
    case "number":
      return (
        <span className="text-foreground tabular-nums">
          {new Intl.NumberFormat(locale).format(value.value)}
        </span>
      );
    case "boolean":
      return (
        <span className={value.value ? "text-foreground" : "text-muted-foreground"}>
          {value.value
            ? gt({ context: "boolean workflow value" })`yes`
            : gt({ context: "boolean workflow value" })`no`}
        </span>
      );
    case "link":
      return (
        <SharedTooltipTrigger
          label={value.url}
          render={
            <a
              href={value.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex max-w-full min-w-0 items-baseline gap-1 rounded-sm text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
            >
              <span className="truncate">
                {value.host}
                {value.path ? <span className="text-muted-foreground">{value.path}</span> : null}
              </span>
              <ExternalLinkIcon
                aria-hidden
                className="size-3 shrink-0 self-center text-muted-foreground"
              />
            </a>
          }
        />
      );
    case "thread":
      return (
        <WorkflowResultThreadLink
          environmentId={environmentId}
          thread={{ threadId: value.threadId, environmentId: value.environmentId }}
          onOpenThread={onOpenThread}
        />
      );
    case "time": {
      const absolute = formatAbsoluteTimestamp(value.iso, value.dateOnly, locale);
      if (value.dateOnly) {
        return <span className="text-foreground tabular-nums">{absolute}</span>;
      }
      return (
        <SharedTooltipTrigger
          label={absolute}
          render={
            <time dateTime={value.iso} className="text-foreground tabular-nums">
              <RelativeLabel value={value.iso} />
            </time>
          }
        />
      );
    }
    case "id":
      return <CopyIdValue text={value.text} />;
    case "empty":
      return (
        <span className="text-muted-foreground">
          {gt({ context: "empty workflow value" })`none`}
        </span>
      );
    case "list": {
      const keyedItems = withUniqueKeys(value.items, workflowValueText);
      return (
        <span className="break-words text-foreground">
          {keyedItems.map(({ key, item }, index) => (
            <Fragment key={key}>
              {index > 0 ? ", " : null}
              <InlineWorkflowValue
                value={item}
                environmentId={environmentId}
                onOpenThread={onOpenThread}
              />
            </Fragment>
          ))}
        </span>
      );
    }
    case "prose":
    case "html":
    case "table":
    case "group":
      return <span className="break-words text-foreground">{workflowValueText(value)}</span>;
  }
}

const LIST_PREVIEW_COUNT = 8;
const TIMELINE_PREVIEW_COUNT = 5;
const TABLE_PREVIEW_COUNT = 10;

function ListValueView({
  value,
  environmentId,
  title,
  onOpenThread,
  depth,
}: {
  readonly value: Extract<WorkflowValue, { readonly kind: "list" }>;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
  readonly depth: number;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const totalCount = value.items.length + value.more;
  const visibleItems = withUniqueKeys(
    expanded ? value.items : value.items.slice(0, LIST_PREVIEW_COUNT),
    workflowValueText,
  );
  const hasHidden = value.items.length > LIST_PREVIEW_COUNT;
  const hasGroups = value.items.some((item) => item.kind === "group");
  return (
    <div>
      <ul className={cn("text-sm leading-6", hasGroups ? "space-y-2.5" : "space-y-0.5")}>
        {visibleItems.map(({ key, item }) => (
          <li key={key} className="min-w-0">
            <WorkflowValueView
              value={item}
              environmentId={environmentId}
              title={title}
              onOpenThread={onOpenThread}
              depth={depth + 1}
            />
          </li>
        ))}
      </ul>
      {hasHidden ? (
        <button
          type="button"
          aria-expanded={expanded}
          className="mt-1 cursor-pointer rounded-sm text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? gt`Show less` : gt`Show all ${{ count: totalCount }}`}
        </button>
      ) : null}
      {value.more > 0 && (expanded || !hasHidden) ? (
        <p className="mt-1 text-xs text-muted-foreground">{gt`${{ count: value.more }} more in JSON`}</p>
      ) : null}
    </div>
  );
}

function TimelineTableView({
  value,
  timeColumn,
  environmentId,
  onOpenThread,
}: {
  readonly value: Extract<WorkflowValue, { readonly kind: "table" }>;
  readonly timeColumn: number;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [expanded, setExpanded] = useState(false);
  const totalCount = value.rows.length + value.more;
  const hasHidden = value.rows.length > TIMELINE_PREVIEW_COUNT;
  const visibleRows = withUniqueKeys(
    expanded ? value.rows : value.rows.slice(-TIMELINE_PREVIEW_COUNT),
    (row) => row.map(workflowValueText).join("|"),
  );
  return (
    <div>
      <div className="grid grid-cols-[max-content_minmax(0,1fr)] items-baseline gap-x-3 gap-y-0.5 text-sm leading-6">
        {visibleRows.map(({ key: rowKey, item: row }) => {
          const timeCell = row[timeColumn];
          const otherCells = withUniqueKeys(
            row.filter((_, index) => index !== timeColumn).filter((cell) => cell.kind !== "empty"),
            workflowValueText,
          );
          return (
            <div key={rowKey} className="contents">
              {timeCell?.kind === "time" ? (
                <SharedTooltipTrigger
                  label={formatAbsoluteTimestamp(timeCell.iso, timeCell.dateOnly, locale)}
                  render={
                    <time
                      dateTime={timeCell.iso}
                      className="text-xs text-muted-foreground tabular-nums"
                    >
                      {formatTimelineTimestamp(timeCell.iso, timeCell.dateOnly, locale)}
                    </time>
                  }
                />
              ) : (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {timeCell === undefined ? "" : workflowValueText(timeCell)}
                </span>
              )}
              <div className="min-w-0 break-words">
                {otherCells.length === 0 ? (
                  <span className="text-muted-foreground">
                    {gt({ context: "empty workflow value" })`none`}
                  </span>
                ) : (
                  otherCells.map(({ key: cellKey, item: cell }, cellIndex) => (
                    <Fragment key={cellKey}>
                      {cellIndex > 0 ? <span className="text-muted-foreground"> · </span> : null}
                      <InlineWorkflowValue
                        value={cell}
                        environmentId={environmentId}
                        onOpenThread={onOpenThread}
                      />
                    </Fragment>
                  ))
                )}
              </div>
            </div>
          );
        })}
      </div>
      {hasHidden ? (
        <button
          type="button"
          aria-expanded={expanded}
          className="mt-1 cursor-pointer rounded-sm text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? gt`Show less` : gt`Show all ${{ count: totalCount }}`}
        </button>
      ) : null}
      {value.more > 0 && (expanded || !hasHidden) ? (
        <p className="mt-1 text-xs text-muted-foreground">{gt`${{ count: value.more }} more in JSON`}</p>
      ) : null}
    </div>
  );
}

function DataTableView({
  value,
  environmentId,
  onOpenThread,
}: {
  readonly value: Extract<WorkflowValue, { readonly kind: "table" }>;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const totalCount = value.rows.length + value.more;
  const hasHidden = value.rows.length > TABLE_PREVIEW_COUNT;
  const columns = withUniqueKeys(value.columns, (column) => column);
  const visibleRows = withUniqueKeys(
    expanded ? value.rows : value.rows.slice(0, TABLE_PREVIEW_COUNT),
    (row) => row.map(workflowValueText).join("|"),
  );
  return (
    <div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr>
              {columns.map(({ key: columnKey, item: column }) => (
                <th
                  key={columnKey}
                  className="pr-4 pb-1 text-left font-normal text-muted-foreground"
                >
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map(({ key: rowKey, item: row }) => {
              const cells = withUniqueKeys(
                row.map((cell, columnIdx) => ({
                  cell,
                  column: columns[columnIdx]?.key ?? workflowValueText(cell),
                })),
                (entry) => entry.column,
              );
              return (
                <tr key={rowKey}>
                  {cells.map(({ key: cellKey, item: { cell } }) => {
                    const wraps =
                      cell.kind === "prose" || (cell.kind === "text" && cell.text.length > 32);
                    return (
                      <td
                        key={cellKey}
                        className={cn(
                          "py-1 pr-4 align-baseline",
                          wraps ? "break-words" : "max-w-72 truncate whitespace-nowrap",
                        )}
                      >
                        <InlineWorkflowValue
                          value={cell}
                          environmentId={environmentId}
                          onOpenThread={onOpenThread}
                        />
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {hasHidden ? (
        <button
          type="button"
          aria-expanded={expanded}
          className="mt-1 cursor-pointer rounded-sm text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? gt`Show less` : gt`Show all ${{ count: totalCount }}`}
        </button>
      ) : null}
      {value.more > 0 && (expanded || !hasHidden) ? (
        <p className="mt-1 text-xs text-muted-foreground">{gt`${{ count: value.more }} more in JSON`}</p>
      ) : null}
    </div>
  );
}

function GroupValueView({
  value,
  environmentId,
  onOpenThread,
  depth,
}: {
  readonly value: Extract<WorkflowValue, { readonly kind: "group" }>;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
  readonly depth: number;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  if (depth >= 3 && !expanded) {
    return (
      <button
        type="button"
        aria-expanded={false}
        className="cursor-pointer rounded-sm text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
        onClick={() => setExpanded(true)}
      >
        {gt`${plural(
          { count: value.fields.length },
          {
            one: gtPart`${{ count: value.fields.length }} field`,
            other: gtPart`${{ count: value.fields.length }} fields`,
          },
        )}`}
      </button>
    );
  }
  return (
    <dl
      className={cn(
        "grid grid-cols-[fit-content(10rem)_minmax(0,1fr)] items-baseline gap-x-5 gap-y-1 text-sm leading-6",
        depth > 0 && "pl-3",
      )}
    >
      {value.fields.map((field) =>
        isInlineWorkflowValue(field.value) ? (
          <div key={field.key} className="contents">
            <FieldLabel field={field} />
            <dd className="min-w-0 break-words">
              <InlineWorkflowValue
                value={field.value}
                environmentId={environmentId}
                onOpenThread={onOpenThread}
              />
            </dd>
          </div>
        ) : (
          <div key={field.key} className="col-span-2 mt-1.5 min-w-0">
            <FieldLabel field={field} />
            <dd className="mt-0.5 min-w-0">
              <WorkflowValueView
                value={field.value}
                environmentId={environmentId}
                title={field.label}
                onOpenThread={onOpenThread}
                depth={depth + 1}
              />
            </dd>
          </div>
        ),
      )}
    </dl>
  );
}

function WorkflowValueView({
  value,
  environmentId,
  title,
  onOpenThread,
  depth = 0,
}: {
  readonly value: WorkflowValue;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
  readonly depth?: number;
}) {
  if (isInlineWorkflowValue(value)) {
    return (
      <p className="text-sm leading-6 break-words">
        <InlineWorkflowValue
          value={value}
          environmentId={environmentId}
          onOpenThread={onOpenThread}
        />
      </p>
    );
  }
  switch (value.kind) {
    case "prose":
      return (
        <ChatMarkdown
          text={value.text}
          cwd={undefined}
          environmentId={environmentId}
          previewMarkdownFences
          className="text-sm"
        />
      );
    case "html":
      return <WorkflowHtmlBlock key={value.html} html={value.html} title={title} />;
    case "list":
      return (
        <ListValueView
          value={value}
          environmentId={environmentId}
          title={title}
          onOpenThread={onOpenThread}
          depth={depth}
        />
      );
    case "table":
      return value.timeColumn !== null ? (
        <TimelineTableView
          value={value}
          timeColumn={value.timeColumn}
          environmentId={environmentId}
          onOpenThread={onOpenThread}
        />
      ) : (
        <DataTableView value={value} environmentId={environmentId} onOpenThread={onOpenThread} />
      );
    case "group":
      return (
        <GroupValueView
          value={value}
          environmentId={environmentId}
          onOpenThread={onOpenThread}
          depth={depth}
        />
      );
  }
}

function FailureLog({ text }: { readonly text: string }) {
  return (
    <pre className="mt-2 rounded-md bg-muted/40 p-3 font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap text-destructive-foreground">
      {text}
    </pre>
  );
}

/** A step with nothing to show but that it happened, and what it left behind. */
function Note({
  label,
  action,
  children,
  detail,
}: {
  readonly label: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
  readonly detail?: ReactNode;
}) {
  return (
    <FeedCard label={label}>
      <CardHead mark={null} sub={children} action={action} />
      {detail}
    </FeedCard>
  );
}

function QuickStepItem({
  step,
  displayName,
  hideTitle = false,
  environmentId,
  onOpenThread,
}: {
  readonly step: WorkflowQuickSteps["steps"][number];
  readonly displayName: string;
  readonly hideTitle?: boolean;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
}) {
  const [showJson, setShowJson] = useState(false);
  const value = workflowResultValue(step.result);
  if (value === null) {
    return hideTitle ? null : <li className="text-xs text-muted-foreground">{displayName}</li>;
  }
  const isCompactGroup =
    value.kind === "group" &&
    value.fields.length <= 4 &&
    value.fields.every((field) => isInlineWorkflowValue(field.value));
  if (isCompactGroup) {
    return (
      <li className="min-w-0">
        {hideTitle ? null : (
          <div className="text-sm font-medium text-foreground">{displayName}</div>
        )}
        <p className="mt-0.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm leading-6">
          {value.fields.map((field, index) => (
            <Fragment key={field.key}>
              {index > 0 ? <span className="text-muted-foreground/60">·</span> : null}
              <span className="inline-flex items-baseline gap-1.5">
                {field.label === field.key ? (
                  <span className="text-xs text-muted-foreground">{field.label}</span>
                ) : (
                  <SharedTooltipTrigger
                    label={field.key}
                    render={<span className="text-xs text-muted-foreground">{field.label}</span>}
                  />
                )}
                <InlineWorkflowValue
                  value={field.value}
                  environmentId={environmentId}
                  onOpenThread={onOpenThread}
                />
              </span>
            </Fragment>
          ))}
        </p>
      </li>
    );
  }
  return (
    <li className="min-w-0">
      <div className="flex items-center justify-between gap-2">
        {hideTitle ? (
          <span />
        ) : (
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
            {displayName}
          </span>
        )}
        {canToggleRawJson(value) ? (
          <RawJsonToggle open={showJson} onToggle={() => setShowJson((open) => !open)} />
        ) : null}
      </div>
      {showJson ? (
        <RawJsonBlock raw={step.result} />
      ) : (
        <div className="mt-1">
          <WorkflowValueView
            value={value}
            environmentId={environmentId}
            title={displayName}
            onOpenThread={onOpenThread}
          />
        </div>
      )}
    </li>
  );
}

function WorkflowQuickStepsCard({
  row,
  hideSingleTitle = false,
  environmentId,
  onOpenThread,
}: {
  readonly row: WorkflowQuickSteps;
  readonly hideSingleTitle?: boolean;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
}) {
  const gt = useGT();
  const formatPool = (pool: string) => gt`Waited for ${{ pool }}`;
  const omitTitle = hideSingleTitle && row.steps.length === 1;
  return (
    <FeedCard label={gt`Quick steps`}>
      <ul className="space-y-3">
        {row.steps.map((step) => (
          <QuickStepItem
            key={step.name}
            step={step}
            displayName={cleanStepName(step.name, formatPool)}
            hideTitle={omitTitle}
            environmentId={environmentId}
            onOpenThread={onOpenThread}
          />
        ))}
      </ul>
    </FeedCard>
  );
}

function WorkflowBeatCard({
  environmentId,
  beat,
  child,
  nowMs,
  inInspector = false,
  onSelect,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly beat: WorkflowBeat;
  readonly child: WorkflowRunNode | null;
  readonly nowMs: number;
  readonly inInspector?: boolean;
  readonly onSelect: (runId: string) => void;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const sessionId = useEnvironmentSessionId(environmentId);
  const [showJson, setShowJson] = useState(false);
  const under = beat.status === "running";
  const length = formatCoarseDuration(elapsedOf(beat), m);
  const tries = beat.attempts > 1 ? ` · ${nthTry(beat.attempts, m)}` : "";
  switch (beat.kind) {
    case "agent":
      return (
        <WorkflowAgentCard
          environmentId={environmentId}
          beat={beat}
          inInspector={inInspector}
          onOpenThread={onOpenThread}
        />
      );
    case "ask": {
      const answer = workflowAnswer(beat.result);
      const withdrawal = answer === null ? workflowWithdrawal(beat.result) : null;
      if (withdrawal !== null)
        return (
          <Note
            label={beat.name}
            detail={
              <p className="mt-3 text-sm">
                {withdrawal.reason === null
                  ? gt`Withdrawn by ${{ by: withdrawal.by }}.`
                  : gt`Withdrawn by ${{ by: withdrawal.by }}: ${{ reason: withdrawal.reason }}`}
              </p>
            }
          >{`${gt`withdrawn`} · ${length}`}</Note>
        );
      if (answer === null)
        return <Note label={beat.name}>{`${gt`nobody answered`} · ${length}`}</Note>;
      // This client's own answer reads "You"; anyone else's, another device of yours too, its name.
      const who = isOwnWorkflowAnswer(answer, sessionId) ? null : answer.answeredBy;
      return (
        <FeedCard label={beat.name}>
          <CardHead mark={null} sub={length} />
          <p className="mt-3 text-sm">
            {who !== null && answer.reason === null ? (
              <T>
                <Var>{who}</Var> said{" "}
                <span className="font-semibold">
                  <Var>{answer.choice}</Var>
                </span>
                .
              </T>
            ) : who !== null ? (
              <T>
                <Var>{who}</Var> said{" "}
                <span className="font-semibold">
                  <Var>{answer.choice}</Var>
                </span>
                : <Var>{answer.reason}</Var>
              </T>
            ) : answer.reason === null ? (
              <T>
                You said{" "}
                <span className="font-semibold">
                  <Var>{answer.choice}</Var>
                </span>
                .
              </T>
            ) : (
              <T>
                You said{" "}
                <span className="font-semibold">
                  <Var>{answer.choice}</Var>
                </span>
                : <Var>{answer.reason}</Var>
              </T>
            )}
          </p>
          {answer.answeredAt === null ? null : (
            <p className="mt-1 text-xs text-muted-foreground">
              <T>
                answered{" "}
                <Var>
                  <RelativeLabel value={answer.answeredAt} />
                </Var>
              </T>
            </p>
          )}
        </FeedCard>
      );
    }
    case "sleep": {
      if (!under) return <Note label={beat.name}>{`${gt`slept`} · ${length}`}</Note>;
      const wakes = beat.detail === null ? Number.NaN : Date.parse(beat.detail);
      return (
        <FeedCard label={beat.name}>
          <CardHead
            mark={<MoonIcon className="size-3.5 text-muted-foreground" />}
            sub={<LiveSleepCountdown wakesMs={wakes} />}
          />
        </FeedCard>
      );
    }
    case "wait":
      if (!under) return <Note label={beat.name}>{`${gt`waited`} · ${length}`}</Note>;
      return (
        <FeedCard label={beat.name}>
          <CardHead
            mark={<HourglassIcon className="size-3.5 text-muted-foreground" />}
            sub={
              <T>
                <Var>
                  <LiveDuration startMs={beat.startMs} endMs={beat.endMs} live coarse />
                </Var>{" "}
                so far
              </T>
            }
          />
        </FeedCard>
      );
    case "queue":
      if (!under) return <Note label={beat.name}>{`${gt`queued`} · ${length}`}</Note>;
      return (
        <FeedCard label={beat.name}>
          <CardHead
            mark={<HourglassIcon className="size-3.5 text-muted-foreground" />}
            sub={
              <>
                {queuedText(beat, m)} ·{" "}
                <LiveDuration startMs={beat.startMs} endMs={beat.endMs} live coarse />
              </>
            }
          />
        </FeedCard>
      );
    case "run": {
      const title = beat.childRun?.title ?? beat.name;
      return (
        <FeedCard label={title}>
          <CardHead
            mark={<WorkflowChip name={beat.childRun?.workflow ?? beat.name} />}
            sub={
              child === null
                ? `${beat.childRun?.workflow ?? ""} · ${length}`
                : `${child.run.workflow} · ${workflowRunNow(child, m, nowMs)}`
            }
            action={
              <>
                {child === null ? null : <WorkflowStateWord node={child} />}
                <Button
                  size="compact"
                  variant="outline"
                  disabled={beat.childRun === null}
                  onClick={() => beat.childRun !== null && onSelect(beat.childRun.runId)}
                >
                  <T>Open run</T>
                </Button>
              </>
            }
          />
        </FeedCard>
      );
    }
    case "step": {
      if (under) {
        return (
          <FeedCard label={beat.name}>
            <CardHead
              mark={<span aria-hidden className="size-1.5 rounded-full bg-info" />}
              sub={
                <>
                  <T>
                    running for{" "}
                    <Var>
                      <LiveDuration startMs={beat.startMs} endMs={beat.endMs} live coarse />
                    </Var>
                  </T>
                  {tries}
                </>
              }
            />
          </FeedCard>
        );
      }
      const resultValue = workflowResultValue(beat.result);
      return (
        <Note
          label={beat.name}
          action={
            canToggleRawJson(resultValue) ? (
              <RawJsonToggle open={showJson} onToggle={() => setShowJson((open) => !open)} />
            ) : null
          }
          detail={
            <>
              {beat.status === "failed" && beat.detail ? <FailureLog text={beat.detail} /> : null}
              {resultValue === null ? null : showJson ? (
                <RawJsonBlock raw={beat.result} />
              ) : (
                <div className="mt-2">
                  <WorkflowValueView
                    value={resultValue}
                    environmentId={environmentId}
                    title={beat.name}
                    onOpenThread={onOpenThread}
                  />
                </div>
              )}
            </>
          }
        >
          {beat.status === "failed" ? `${gt`failed`} · ${length}` : length}
          {tries}
        </Note>
      );
    }
  }
}

/** An agent step's way to its thread: quiet neutral action so blue stays reserved for live state. */
function WorkflowThreadAction({
  environmentId,
  thread,
  live,
  open,
  expanded,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly thread: WorkflowThreadTarget;
  readonly live: boolean;
  readonly open: boolean;
  readonly expanded: boolean;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
}) {
  const gt = useGT();
  const threadEnvironmentId =
    thread.environmentId == null ? environmentId : EnvironmentId.make(thread.environmentId);
  const threadOpen = useWorkflowThreadOpen(environmentId, threadEnvironmentId);
  if (threadOpen.open === "unavailable") {
    return (
      <span className="truncate text-xs text-muted-foreground">
        <T>
          Thread on <Var>{threadEnvironmentId}</Var>
        </T>
      </span>
    );
  }
  const label = live ? gt`Open live thread` : gt`Open thread`;
  return (
    <button
      type="button"
      data-thread-action
      aria-label={label}
      aria-pressed={open}
      className={cn(
        "inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
        open
          ? "bg-accent font-medium text-foreground"
          : live
            ? "text-foreground/85 hover:bg-accent hover:text-foreground"
            : expanded
              ? "text-muted-foreground hover:bg-accent hover:text-foreground"
              : "text-muted-foreground/45 group-hover/row:text-muted-foreground group-focus-within/row:text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
      onClick={() => onOpenThread(thread)}
    >
      {live || open ? <BotIcon aria-hidden className="size-3" /> : null}
      {live ? <span>{gt`Live`}</span> : open ? <span>{gt`Thread`}</span> : null}
      <ArrowUpRightIcon aria-hidden className="size-3.5" />
    </button>
  );
}

function WorkflowAgentCard({
  environmentId,
  beat,
  inInspector = false,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly beat: WorkflowBeat;
  readonly inInspector?: boolean;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [all, setAll] = useState(false);
  const elsewhere = beat.thread !== null && beat.thread.environmentId !== null;
  const threadEnvironmentId =
    beat.thread?.environmentId == null
      ? environmentId
      : EnvironmentId.make(beat.thread.environmentId);
  const threadOpen = useWorkflowThreadOpen(environmentId, threadEnvironmentId);
  const shell = useQuietThreadShell(
    beat.thread === null
      ? null
      : scopeThreadRef(threadEnvironmentId, ThreadId.make(beat.thread.threadId)),
  );
  const under = beat.status === "running";
  const length = under || inInspector ? null : formatCoarseDuration(elapsedOf(beat), m);
  const summary = workflowAgentSummary(beat);
  const factsValue =
    summary.facts.length === 0
      ? null
      : workflowResultValue(
          Object.fromEntries(summary.facts.map((fact) => [fact.label, fact.value])),
        );
  const start = summary.said === null ? null : workflowSaidStart(summary.said, SAID_SHOWN);
  const sub = [
    shell === null ? null : formatModelSlugName(shell.modelSelection.model),
    length,
    !inInspector && beat.attempts > 1 ? nthTry(beat.attempts, m) : null,
    elsewhere ? gt`on ${{ environment: threadOpen.label ?? threadEnvironmentId }}` : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <FeedCard label={beat.name}>
      <CardHead mark={null} sub={sub} />
      {beat.status === "failed" && beat.detail ? <FailureLog text={beat.detail} /> : null}
      {summary.said === null ? null : (
        <div className="mt-2">
          <ChatMarkdown
            text={start !== null && !all ? start : summary.said}
            cwd={undefined}
            environmentId={environmentId}
            previewMarkdownFences
            className="text-sm"
          />
          {start !== null ? (
            <button
              type="button"
              aria-expanded={all}
              className="mt-1 cursor-pointer text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
              onClick={() => setAll(!all)}
            >
              {all ? gt`Show less` : gt`Show more`}
            </button>
          ) : null}
        </div>
      )}
      {factsValue === null ? null : (
        <div className="mt-2">
          <WorkflowValueView
            value={factsValue}
            environmentId={environmentId}
            title={beat.name}
            onOpenThread={onOpenThread}
          />
        </div>
      )}
    </FeedCard>
  );
}
