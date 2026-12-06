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
  ArrowLeftIcon,
  BotIcon,
  CheckIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  HourglassIcon,
  MoonIcon,
} from "lucide-react";
import { secondTick } from "@t3tools/client-runtime/clock";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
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
import { formatRelativeTime, formatRelativeTimeLabel } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  buildWorkflowFeed,
  buildWorkflowTimeline,
  workflowRunChildren,
  workflowAgentSummary,
  isOwnWorkflowAnswer,
  workflowAnswer,
  workflowChip,
  workflowFlowFocus,
  workflowPausedBeat,
  workflowResultLines,
  workflowRunNow,
  workflowRunState,
  workflowReferenceLabel,
  workflowWithdrawal,
  workflowSaidStart,
  workflowStepReferences,
  workflowStepTime,
  workflowOneLine,
  type WorkflowBeat,
  type WorkflowFeedRow,
  type WorkflowQuickSteps,
  type WorkflowRunNode,
  type WorkflowRunTone,
} from "@t3tools/client-runtime/workflows";
import { WorkflowReferenceChip, WorkflowReferenceMark } from "./WorkflowReferences";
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

function stepHasMeaningfulDetails(beat: WorkflowBeat, touchedCount: number): boolean {
  if (touchedCount > 0) return true;
  if (beat.status === "failed" || beat.status === "running") return true;
  if (beat.kind !== "step") return true;
  return workflowResultLines(beat.result).length > 0;
}

function stepAsideSummary(result: WorkflowBeat["result"]): string | null {
  for (const line of workflowResultLines(result)) {
    const trimmed = line.value.trim();
    if (trimmed === "" || trimmed.startsWith("{") || trimmed.startsWith("[")) continue;
    return line.label === null ? trimmed : `${line.label}: ${trimmed}`;
  }
  return null;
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
  const stop = async () => {
    if (busy || run === null) return;
    const target = { environmentId, input: { runId: run.runId } };
    // Busy while the dialog is up, so a second click does not open a second one.
    setBusy(true);
    const confirmed = await (requestConfirmDialog(
      gt`Cancel ${{ title: run.title }}? Its agents stop and the run cannot be resumed.`,
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (!confirmed) return setBusy(false);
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

/** Reading column for one run: observed steps only, expanding in place. */
export function WorkflowRunFeed({
  environmentId,
  node,
  parent,
  ask,
  links,
  isShown,
  shownThread,
  onSelect,
  onOpenThread,
  onOpenReference,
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
  readonly onSelect: (runId: string) => void;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
  readonly onOpenReference: (reference: WorkflowRunSubject, opener: HTMLButtonElement) => void;
  /** On a narrow screen, the way back to the list. */
  readonly onBack?: (() => void) | undefined;
}) {
  const { run } = node;
  const gt = useGT();
  const m = useMessages();
  const clockMs = useRunNowMs(node.run.endedAt === null);
  // An ended run's last step can still read as running for a moment; it ran until the run ended.
  const nowMs = node.run.endedAt === null ? clockMs : Date.parse(node.run.endedAt);
  const [picked, setPicked] = useState<string | null>(null);
  // Steps already there when the run opens are simply shown; only later ones arrive with motion.
  const [openedAtMs] = useState(() => Date.now());
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({ environmentId, input: { runId: run.runId } }),
  );
  const controls = useWorkflowRunControls(environmentId, run);
  const ended = run.endedAt !== null;
  const held = isWorkflowRunHeld(run);
  const ranMs = ended
    ? Date.parse(run.endedAt) - Date.parse(run.startedAt)
    : wholeSeconds(nowMs - Date.parse(run.startedAt));
  const steps = detail.data?.steps;
  const references = detail.data?.references ?? [];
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
  const beats = (feed ?? []).flatMap((row) =>
    row.kind === "quick" ? [] : row.kind === "together" ? row.beats : [row],
  );
  const questionOf = (beat: WorkflowBeat) =>
    beat.kind === "ask" && beat.status === "running"
      ? (node.questions.find((question) => question.name === beat.name) ?? null)
      : null;
  const loose = node.questions.filter(
    (question) => !beats.some((beat) => questionOf(beat) === question),
  );
  const pausedAt = feed === null ? null : workflowPausedBeat(feed, run.status);
  const stepCard = (beat: WorkflowBeat) => (
    <WorkflowBeatCard
      environmentId={environmentId}
      beat={beat}
      child={node.children.find((child) => child.run.runId === beat.childRun?.runId) ?? null}
      nowMs={nowMs}
      onSelect={onSelect}
    />
  );
  // A list sends a large result cut short; the run itself has all of it.
  const resultLines = workflowResultLines(detail.data?.run?.result ?? run.result);
  const pausedApart = run.status === "paused" && pausedAt === null;
  const keys = new Set([
    ...(feed ?? []).flatMap((row) => (row.kind === "quick" ? [`quick:${row.steps[0]?.name}`] : [])),
    ...beats.map((beat) => `step:${beat.name}`),
    ...(pausedApart ? ["pause"] : []),
    ...(ended ? ["end"] : []),
  ]);
  const latest = (found: ReadonlyArray<WorkflowBeat>) =>
    found.reduce<WorkflowBeat | undefined>(
      (best, beat) => (best === undefined || beat.endMs >= best.endMs ? beat : best),
      undefined,
    );
  const lastAgent = latest(
    beats.filter((beat) => beat.kind === "agent" && beat.status === "completed"),
  );
  // A finished run opens on its last agent's reply; its result has a section of its own.
  const focus =
    feed === null
      ? null
      : ended
        ? lastAgent === undefined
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
  const automatic = asking ? (before === null ? null : `step:${before.name}`) : focus;
  const expanded = picked === null ? automatic : keys.has(picked) ? picked : null;
  const toggle = (key: string) => setPicked(key === expanded ? COLLAPSED : key);
  const endWord =
    run.status === "completed"
      ? gt({ context: "how a workflow run ended" })`Finished`
      : run.status === "stopped"
        ? gt({ context: "how a workflow run ended" })`Stopped`
        : run.status === "skipped"
          ? gt({ context: "how a workflow run ended" })`Skipped`
          : gt({ context: "how a workflow run ended" })`Cancelled`;
  const expansion = (key: string): ReactNode => {
    if (key !== expanded) return null;
    if (key === "end") {
      return run.detail ? (
        <p className="text-sm break-words whitespace-pre-wrap text-muted-foreground">
          {run.detail}
        </p>
      ) : null;
    }
    if (key === "pause") return run.detail ? <PauseReason run={run} nowMs={nowMs} /> : null;
    const quick = (feed ?? []).find(
      (row) => row.kind === "quick" && `quick:${row.steps[0]?.name}` === key,
    );
    if (quick?.kind === "quick") return <WorkflowQuickStepsCard row={quick} />;
    const beat = beats.find((candidate) => `step:${candidate.name}` === key);
    if (beat === undefined) return null;
    // With one reference, the header already says it.
    const touched = references.length > 1 ? workflowStepReferences(references, beat.name) : [];
    return (
      <div data-step={beat.name}>
        {stepCard(beat)}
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
      </div>
    );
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
    ) : (
      <span className="flex items-center gap-1.5">
        <WorkflowStateWord node={node} />
        <MetaDot />
        <span className="tabular-nums">
          {run.status === "paused"
            ? workflowRunNow(node, m, nowMs)
            : formatCoarseDuration(ranMs, m)}
        </span>
      </span>
    );
  const [linksOpen, setLinksOpen] = useState(() => ask !== null);

  return (
    <article aria-label={run.title} className="flex w-full min-w-0 flex-col px-5 pt-7 pb-10">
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
          <h2 className="min-w-0 flex-1 text-xl leading-7 font-semibold break-words">{headline}</h2>
          {ended || held ? null : (
            <Button
              size="compact"
              variant="ghost"
              disabled={controls.busy || !controls.canCancel}
              title={gt`Cancel run`}
              onClick={() => void controls.stop()}
            >
              {gt`Stop`}
            </Button>
          )}
        </div>
        <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
          {status}
          <MetaDot />
          <span>{run.workflow}</span>
          <MetaDot />
          <span>
            <T>
              started{" "}
              <Var>
                <RelativeLabel value={run.startedAt} />
              </Var>
            </T>
          </span>
          {run.retired ? (
            <>
              <MetaDot />
              <span>
                <T>its version is no longer registered</T>
              </span>
            </>
          ) : null}
          {subject === undefined ? null : (
            <>
              <MetaDot />
              <WorkflowReferenceLink
                reference={subject}
                open={isShown(subject)}
                onOpen={(opener) => onOpenReference(subject, opener)}
              />
            </>
          )}
        </p>
      </header>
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
      <div className="mt-5 border-t" />
      {Boolean(detail.error) || feed === null ? (
        detail.error ? (
          <p className="mt-4 text-xs text-destructive">{detail.error}</p>
        ) : (
          <p className="mt-4 text-xs text-muted-foreground" role="status">
            <T>Loading steps…</T>
          </p>
        )
      ) : (
        <div className="mt-3">
          <WorkflowTimeline
            environmentId={environmentId}
            rows={feed}
            node={node}
            references={references}
            nowMs={nowMs}
            expanded={expanded}
            expansion={expansion}
            onToggle={toggle}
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
      {ended && resultLines.length > 0 ? (
        <section aria-label={gt`Result`} className="mt-5 border-t pt-4">
          <h3 className="text-xs font-medium text-muted-foreground">
            <T context="what a workflow run ended with">Result</T>
          </h3>
          <ResultLines lines={resultLines} environmentId={environmentId} title={headline} />
        </section>
      ) : null}
      {references.length === 0 ? null : (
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

// A step the person closed, so the panel stops opening one on its own.
const COLLAPSED = ":collapsed";

function MetaDot() {
  return <span aria-hidden>·</span>;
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
    <span className="flex items-center gap-1.5">
      <span className={cn("font-medium", WORKFLOW_TONE_CLASS[tone])}>{word}</span>
      <MetaDot />
      <span>{children}</span>
    </span>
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
            ? gt`tries again by itself in ${{ duration: formatDuration(resumes - nowMs, m) }}`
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
}: {
  readonly tone: StepTone;
  /** It started while the run was open here. */
  readonly pulse: boolean;
  /** It ended while the run was open here. */
  readonly draw: boolean;
}) {
  if (tone === "done") {
    return (
      <span aria-hidden className="relative z-10 grid size-5 shrink-0 place-items-center">
        <span
          className={cn(
            "size-2 rounded-full bg-muted-foreground/45 ring-2 ring-background",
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
  expandable = true,
  onPick,
  sub = false,
}: {
  readonly tone: StepTone;
  /** It started while the run was open here, so it arrives instead of just being there. */
  readonly enters: boolean;
  /** It ended while the run was open here. */
  readonly draw: boolean;
  /** A small mark before the name, such as the agent's provider. */
  readonly lead?: ReactNode;
  readonly name: string;
  /** A quieter word after the name, such as the agent's model. */
  readonly note?: string | null;
  readonly verb?: string | null;
  readonly verbTone?: keyof typeof VERB_TONE;
  readonly aside?: string | null;
  readonly asideTone?: "failed";
  readonly duration?: string | null;
  /** A way out of the run from this step, such as its agent's thread; shown whether or not it is open. */
  readonly action?: ReactNode;
  /** What it did shows in place, under it. */
  readonly expanded: boolean;
  /** False when expanding would add nothing beyond the row itself. */
  readonly expandable?: boolean;
  readonly onPick: () => void;
  /** A step of a fork, hanging off the branch rather than the rail. */
  readonly sub?: boolean;
}) {
  const live = tone === "working" || tone === "input";
  const mark = sub ? (
    <span aria-hidden className="relative z-10 grid size-5 shrink-0 place-items-center">
      <span
        className={cn(
          "size-2.5 rounded-full border-2",
          tone === "done"
            ? "border-transparent bg-muted-foreground/45"
            : tone === "failed"
              ? "border-destructive bg-destructive"
              : tone === "input"
                ? "border-warning bg-warning"
                : tone === "working"
                  ? "border-info bg-info"
                  : "border-muted-foreground/50 bg-background",
        )}
      />
    </span>
  ) : (
    <StepMark tone={tone} pulse={enters} draw={draw} />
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
              live || expanded ? "font-medium text-foreground" : "text-foreground/75",
            )}
          >
            {name}
          </span>
          {expandable ? (
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 self-center text-muted-foreground transition-all",
                expanded
                  ? "rotate-90 opacity-60"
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
      className={cn(
        "group/row relative isolate flex w-full min-w-0 items-center gap-2.5",
        sub ? "py-1 ps-1" : "py-1.5",
        enters ? "motion-safe:animate-step-in" : null,
      )}
    >
      {/* The highlight starts past the mark, so the rail and the branch stay whole. */}
      {expandable ? (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0 start-6 -end-2 -z-10 rounded-lg group-hover/row:bg-accent/60"
        />
      ) : null}
      {expandable ? (
        <button
          type="button"
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left after:absolute after:inset-0 after:content-['']"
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
        <span className={cn("max-w-[40%] shrink-0 truncate text-xs", VERB_TONE[verbTone])}>
          {verb}
        </span>
      ) : null}
      <span className="min-w-12 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
        {duration ?? ""}
      </span>
    </div>
  );
}

/** The rail beside a row: from the row above to this mark, and on to the next unless it is last. */
function Rail({ first, last }: { readonly first: boolean; readonly last: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute start-[9px] w-0.5 bg-border",
        first ? "top-4" : "top-0",
        last ? "h-4" : "bottom-0",
        first && last ? "hidden" : null,
      )}
    />
  );
}

// A fork leaves the rail under its mark, runs through each step's dot, and rejoins the rail.
// The rail's centre is 10px in and a step's dot 39px in; the mark ends 26px down, the first dot
// sits 46px down, and each dot is 14px below its own row's top.
function BranchOut() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 32 20"
      className="pointer-events-none absolute start-[9px] top-[26px] h-5 w-8 overflow-visible"
    >
      <path
        d="M1 0V1Q1 7 7 7H24Q30 7 30 13V20"
        fill="none"
        strokeWidth={2}
        className="stroke-border"
      />
    </svg>
  );
}

function BranchBack() {
  return (
    <>
      <svg
        aria-hidden
        viewBox="0 0 32 14"
        className="pointer-events-none absolute -start-4 top-3.5 h-3.5 w-8 overflow-visible"
      >
        <path
          d="M30 0Q30 7 24 7H7Q1 7 1 13V14"
          fill="none"
          strokeWidth={2}
          className="stroke-border"
        />
      </svg>
      <span
        aria-hidden
        className="pointer-events-none absolute -start-4 top-7 bottom-0 w-0.5 bg-border"
      />
    </>
  );
}

/**
 * The run as it went, one line per step that took time or involved someone. Steps that ran at once
 * hang off a branch. It never draws what comes next: a run can branch, so the rail just goes on.
 */
function WorkflowTimeline({
  environmentId,
  rows,
  node,
  references,
  nowMs,
  expanded,
  expansion,
  onToggle,
  shownThread,
  onOpenThread,
  loose,
  paused,
  asking,
  end,
  openedAtMs,
}: {
  readonly environmentId: EnvironmentId;
  readonly rows: ReadonlyArray<WorkflowFeedRow>;
  readonly node: WorkflowRunNode;
  readonly references: ReadonlyArray<WorkflowRunReference>;
  readonly nowMs: number;
  /** The step open in place. */
  readonly expanded: string | null;
  /** What an open step shows under its row. */
  readonly expansion: (key: string) => ReactNode;
  readonly onToggle: (key: string) => void;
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
  const opened = (key: string) => {
    const content = expanded === key ? expansion(key) : null;
    return content === null ? null : <div className="ms-7 pt-1 pb-3">{content}</div>;
  };
  const formatPool = (pool: string) => gt`Waited for ${{ pool }}`;
  const beatRow = (beat: WorkflowBeat, previousName: string | null, sub = false) => (
    <>
      <WorkflowBeatRow
        environmentId={environmentId}
        beat={beat}
        displayName={
          beat.childRun !== null
            ? cleanRunTitle(beat.childRun.title, beat.childRun.workflow)
            : relativeStepName(beat.name, previousName, formatPool)
        }
        expandable={stepHasMeaningfulDetails(
          beat,
          references.length > 1 ? workflowStepReferences(references, beat.name).length : 0,
        )}
        child={node.children.find((child) => child.run.runId === beat.childRun?.runId) ?? null}
        asks={node.questions.some((asked) => asked.name === beat.name)}
        nowMs={nowMs}
        expanded={expanded === `step:${beat.name}`}
        onPick={() => onToggle(`step:${beat.name}`)}
        threadShown={
          beat.thread !== null &&
          shownThread !== null &&
          beat.thread.threadId === shownThread.thread &&
          (beat.thread.environmentId ?? undefined) === shownThread.env
        }
        onOpenThread={onOpenThread}
        sub={sub}
        openedAtMs={openedAtMs}
      />
      {opened(`step:${beat.name}`)}
    </>
  );
  const items: Array<{
    readonly key: string;
    readonly body: ReactNode;
    /** Its steps hang off a branch, which carries the rail past them. */
    readonly branch?: boolean;
  }> = [];
  let previousStepName: string | null = null;
  for (const row of rows) {
    if (row.kind === "quick") {
      const key = `quick:${row.steps[0]?.name}`;
      // Keyed by its first step, as that step's own row was, so regrouping does not remount it.
      const itemKey = row.steps[0]?.name ?? key;
      const names = row.steps.map((step) => cleanStepName(step.name, formatPool));
      const shownNames = names.slice(0, 2).map((stepName, index) => {
        const display = relativeStepName(
          stepName,
          index === 0 ? previousStepName : names[index - 1]!,
          formatPool,
        );
        return display;
      });
      previousStepName = row.steps.at(-1)?.name ?? previousStepName;
      items.push({
        key: itemKey,
        body: (
          <>
            <TimelineRow
              tone="done"
              // A finished step's own row turns into this one, so it is already there.
              enters={false}
              draw={row.endMs > openedAtMs}
              name={
                names.length <= 2
                  ? shownNames.join(" · ")
                  : gt`${{ names: shownNames.join(" · ") }} and ${{ count: names.length - 2 }} more`
              }
              duration={workflowStepTime(Math.max(0, row.endMs - row.startMs), m, locale)}
              expanded={expanded === key}
              onPick={() => onToggle(key)}
            />
            {opened(key)}
          </>
        ),
      });
      continue;
    }
    if (row.kind === "together") {
      const running = row.beats.filter((beat) => beat.status === "running").length;
      // Steps that only sleep or wait are under way without working.
      const working = row.beats.some(
        (beat) =>
          beat.status === "running" &&
          beat.kind !== "sleep" &&
          beat.kind !== "wait" &&
          beat.kind !== "queue",
      );
      const failed = row.beats.some((beat) => beat.status === "failed");
      const asks = row.beats.some(
        (beat) => beat.status === "running" && node.questions.some((q) => q.name === beat.name),
      );
      const startMs = Math.min(...row.beats.map((beat) => beat.startMs));
      const endMs = Math.max(...row.beats.map((beat) => beat.endMs));
      const first = row.beats[0];
      const basePrevious = previousStepName;
      previousStepName = row.beats.at(-1)?.name ?? previousStepName;
      items.push({
        key: first?.name ?? "together",
        branch: true,
        body: (
          <>
            <div className="flex items-center gap-2.5 py-1.5">
              <StepMark
                tone={
                  asks
                    ? "input"
                    : working
                      ? "working"
                      : running > 0
                        ? "quiet"
                        : failed
                          ? "failed"
                          : "done"
                }
                pulse={startMs > openedAtMs}
                draw={running === 0 && endMs > openedAtMs}
              />
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-sm",
                  running > 0 ? "font-medium" : "text-muted-foreground",
                )}
              >
                {gt`${{ count: row.beats.length }} in parallel`}
              </span>
              {working ? (
                <span className="text-xs text-info-foreground">
                  {gt`${{ count: running }} running`}
                </span>
              ) : null}
              <span className="min-w-12 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
                {workflowStepTime(
                  running > 0 ? wholeSeconds(endMs - startMs) : endMs - startMs,
                  m,
                  locale,
                )}
              </span>
            </div>
            <BranchOut />
            <ol className="relative ms-[9px] ps-4">
              {row.beats.map((beat, index) => {
                const firstBeat = index === 0;
                const lastBeat = index === row.beats.length - 1;
                const prev = index === 0 ? basePrevious : (row.beats[index - 1]?.name ?? null);
                return (
                  <li key={beat.name} className="relative">
                    <span
                      aria-hidden
                      className={cn(
                        "pointer-events-none absolute start-[13px] w-0.5 bg-border",
                        firstBeat ? "top-3.5" : "top-0",
                        lastBeat ? "h-3.5" : "bottom-0",
                        firstBeat && lastBeat ? "hidden" : null,
                      )}
                    />
                    {lastBeat ? <BranchBack /> : null}
                    {beatRow(beat, prev, true)}
                  </li>
                );
              })}
            </ol>
          </>
        ),
      });
      continue;
    }
    const prev = previousStepName;
    previousStepName = row.name;
    items.push({ key: row.name, body: beatRow(row, prev) });
  }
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
          onPick={() => onToggle(`question:${asked.name}`)}
        />
      ),
    });
  }
  if (paused) {
    items.push({
      key: "pause",
      body: (
        <>
          <TimelineRow
            tone={isWorkflowRunHeld(node.run) ? "failed" : "quiet"}
            enters={false}
            draw={false}
            name={gt({ context: "a workflow run is paused" })`Paused`}
            aside={null}
            expanded={expanded === "pause"}
            onPick={() => onToggle("pause")}
          />
          {opened("pause")}
        </>
      ),
    });
  }
  // A finished run needs no closing row: the header says so, and the last step is the end.
  if (end !== null && !completed) {
    const endedMs = Date.parse(node.run.endedAt ?? node.run.updatedAt);
    items.push({
      key: "end",
      body: (
        <>
          <TimelineRow
            tone="ended"
            enters={endedMs > openedAtMs}
            draw={false}
            name={end}
            aside={node.run.detail}
            expanded={expanded === "end"}
            onPick={() => onToggle("end")}
          />
          {opened("end")}
        </>
      ),
    });
  }
  const live = end === null && !asking;
  return (
    <nav aria-label={gt`Steps so far`} className="w-full">
      <ol>
        {items.map((item, index) => (
          <li key={item.key} className="relative">
            <Rail
              first={index === 0}
              last={item.branch === true || (index === items.length - 1 && !live)}
            />
            {item.body}
          </li>
        ))}
      </ol>
      {live ? (
        <div className="flex items-start gap-2.5">
          <span
            aria-hidden
            className="ms-[9px] block h-5 w-0 border-s-2 border-dashed border-border"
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
  child,
  asks,
  nowMs,
  expanded,
  onPick,
  threadShown,
  onOpenThread,
  sub,
  openedAtMs,
}: {
  readonly environmentId: EnvironmentId;
  readonly beat: WorkflowBeat;
  readonly displayName: string;
  readonly expandable: boolean;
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
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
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
  const verb = (() => {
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
        return Number.isFinite(wakes) && wakes > nowMs
          ? gt`wakes in ${{ duration: formatDuration(wholeSeconds(wakes - nowMs), m) }}`
          : gt`about to wake`;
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
      duration={workflowStepTime(elapsedOf(beat), m, locale)}
      action={
        beat.kind === "agent" && beat.thread !== null ? (
          <WorkflowThreadAction
            environmentId={environmentId}
            thread={beat.thread}
            live={under}
            open={threadShown}
            onOpenThread={onOpenThread}
          />
        ) : null
      }
      expanded={expanded}
      expandable={expandable}
      onPick={onPick}
      sub={sub}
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

const looksLikeMarkdown = (value: string) => /[\n`*_#[\]]|<[a-z][\w-]*[\s>]/i.test(value);

function ResultLines({
  lines,
  environmentId,
  title,
}: {
  readonly lines: ReadonlyArray<{ readonly label: string | null; readonly value: string }>;
  readonly environmentId?: EnvironmentId | undefined;
  readonly title?: string | undefined;
}) {
  const gt = useGT();
  if (lines.length === 0) return null;
  const htmlLine = lines.find((line) => line.label?.toLowerCase() === "html") ?? null;
  const remaining = htmlLine === null ? lines : lines.filter((line) => line !== htmlLine);
  return (
    <>
      {remaining.length === 0 ? null : remaining.every((line) => line.label === null) ? (
        <div className="mt-3 space-y-1 text-sm">
          {remaining.map((line) =>
            looksLikeMarkdown(line.value) ? (
              <ChatMarkdown
                key={line.value}
                text={line.value}
                cwd={undefined}
                environmentId={environmentId}
                previewMarkdownFences
                className="text-sm"
              />
            ) : (
              <p key={line.value} className="break-words whitespace-pre-wrap">
                {line.value}
              </p>
            ),
          )}
        </div>
      ) : (
        <Facts
          facts={remaining.map((line) => ({ label: line.label ?? "", value: line.value }))}
          environmentId={environmentId}
        />
      )}
      {htmlLine === null ? null : (
        <WorkflowHtmlBlock
          key={htmlLine.value}
          html={htmlLine.value}
          title={title ?? gt`Workflow result`}
        />
      )}
    </>
  );
}

/** What a step left behind, as a list of names and values. */
function Facts({
  facts,
  environmentId,
}: {
  readonly facts: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly environmentId?: EnvironmentId | undefined;
}) {
  return (
    <dl className="mt-3 grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
      {facts.map((fact) => (
        <div key={fact.label} className="contents">
          <dt className="truncate text-muted-foreground">{fact.label}</dt>
          <dd className="min-w-0 break-words whitespace-pre-wrap">
            {looksLikeMarkdown(fact.value) ? (
              <ChatMarkdown
                text={fact.value}
                cwd={undefined}
                environmentId={environmentId}
                previewMarkdownFences
                className="text-sm"
              />
            ) : (
              fact.value
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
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
  children,
  detail,
}: {
  readonly label: string;
  readonly children: ReactNode;
  readonly detail?: ReactNode;
}) {
  return (
    <FeedCard label={label}>
      <CardHead mark={null} sub={children} />
      {detail}
    </FeedCard>
  );
}

function WorkflowQuickStepsCard({ row }: { readonly row: WorkflowQuickSteps }) {
  const gt = useGT();
  return (
    <FeedCard label={gt`Quick steps`}>
      <ul className="space-y-1.5 text-sm">
        {row.steps.map((step) => (
          <li key={step.name} className="break-words">
            <span className="font-semibold">{step.name}</span>
            <ResultLines lines={workflowResultLines(step.result)} />
          </li>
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
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly beat: WorkflowBeat;
  readonly child: WorkflowRunNode | null;
  readonly nowMs: number;
  readonly onSelect: (runId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const sessionId = useEnvironmentSessionId(environmentId);
  const under = beat.status === "running";
  const length = formatCoarseDuration(elapsedOf(beat), m);
  const tries = beat.attempts > 1 ? ` · ${nthTry(beat.attempts, m)}` : "";
  switch (beat.kind) {
    case "agent":
      return <WorkflowAgentCard environmentId={environmentId} beat={beat} />;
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
            sub={
              Number.isFinite(wakes) && wakes > nowMs
                ? gt`wakes in ${{ duration: formatDuration(wholeSeconds(wakes - nowMs), m) }}`
                : gt`about to wake`
            }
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
            sub={gt`${{ duration: length }} so far`}
          />
        </FeedCard>
      );
    case "queue":
      if (!under) return <Note label={beat.name}>{`${gt`queued`} · ${length}`}</Note>;
      return (
        <FeedCard label={beat.name}>
          <CardHead
            mark={<HourglassIcon className="size-3.5 text-muted-foreground" />}
            sub={`${queuedText(beat, m)} · ${length}`}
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
              sub={`${gt`running for ${{ duration: length }}`}${tries}`}
            />
          </FeedCard>
        );
      }
      const lines = workflowResultLines(beat.result);
      return (
        <Note
          label={beat.name}
          detail={
            <>
              {beat.status === "failed" && beat.detail ? <FailureLog text={beat.detail} /> : null}
              <ResultLines lines={lines} environmentId={environmentId} title={beat.name} />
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

/** An agent step's way to its thread, on the step's own row so it shows while the step is closed. */
function WorkflowThreadAction({
  environmentId,
  thread,
  live,
  open,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly thread: WorkflowThreadTarget;
  readonly live: boolean;
  readonly open: boolean;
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
      aria-pressed={open}
      className={cn(
        "inline-flex cursor-pointer items-center gap-1 rounded-sm text-xs whitespace-nowrap text-info-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
        open && "underline",
      )}
      onClick={() => onOpenThread(thread)}
    >
      <BotIcon aria-hidden className="size-3.5" />
      {live ? gt`Open live thread` : gt`Open thread`}
    </button>
  );
}

function WorkflowAgentCard({
  environmentId,
  beat,
}: {
  readonly environmentId: EnvironmentId;
  readonly beat: WorkflowBeat;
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
  const length = formatCoarseDuration(elapsedOf(beat), m);
  const summary = workflowAgentSummary(beat);
  const start = summary.said === null ? null : workflowSaidStart(summary.said, SAID_SHOWN);
  const liveWord = !under
    ? null
    : shell?.hasPendingUserInput === true
      ? gt({ context: "a workflow step waits on a person's answer" })`Asks you`
      : shell?.hasPendingApprovals === true
        ? gt`waits for your approval`
        : shell?.runtime?.status === "preparing" || shell?.runtime?.status === "starting"
          ? gt`starting`
          : gt`working`;
  const sub = [
    shell === null ? null : formatModelSlugName(shell.modelSelection.model),
    liveWord,
    length,
    beat.attempts > 1 ? nthTry(beat.attempts, m) : null,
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
      {summary.facts.length === 0 ? null : (
        <Facts facts={summary.facts} environmentId={environmentId} />
      )}
    </FeedCard>
  );
}
