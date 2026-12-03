import { T, useGT } from "gt-react";
import { ArrowLeft, ArrowRight, ChevronDown, Sparkles, X } from "lucide-react";
import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react";

import { subscribeLocalStorageKey } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  getTourStorage,
  hasCompletedBasicTurn,
  INITIAL_TOUR_PROGRESS,
  parseTourProgress,
  reduceTourProgress,
  shouldShowTour,
  TOUR_STEPS,
  TOUR_STORAGE_KEY,
  writeTourProgress,
  type MentalModelConcept,
  type TourEvent,
  type TourStepId,
} from "./guidedTour.logic";

const STEP_COPY: Record<
  TourStepId,
  { readonly title: ReactNode; readonly summary: ReactNode; readonly detail: ReactNode }
> = {
  provider: {
    title: <T>Connect a provider</T>,
    summary: <T>Turn on one agent, such as Codex or Claude.</T>,
    detail: (
      <T>
        A provider is the coding agent that reads your prompt and does the work. T3 Code drives the
        agents already installed on your environment; it does not run a model of its own.
      </T>
    ),
  },
  thread: {
    title: <T>Start a thread</T>,
    summary: <T>Choose a project, then send a prompt to open a thread.</T>,
    detail: (
      <T>
        A project is a folder on your environment. A thread is the durable conversation and work
        history attached to that project; it survives provider restarts. A worktree gives the thread
        its own checkout so parallel threads do not collide.
      </T>
    ),
  },
  approval: {
    title: <T>Approve one action</T>,
    summary: <T>When the agent asks, review the request and approve or decline it.</T>,
    detail: (
      <T>
        A turn is one user-to-agent cycle. Permission modes decide when the agent asks: Supervised
        asks each time, Auto-accept edits allows file edits, Auto uses provider review, and Full
        access runs without prompts.
      </T>
    ),
  },
  diff: {
    title: <T>Open the diff</T>,
    summary: <T>See what the turn changed after the agent finishes.</T>,
    detail: (
      <T>
        The workspace is the project folder or worktree the thread edits. Turn diffs and checkpoints
        show what changed at each step, so you can review before anything reaches a branch.
      </T>
    ),
  },
  preview: {
    title: <T>Open a preview</T>,
    summary: <T>Use the Preview tab to see a running app from this environment.</T>,
    detail: (
      <T>
        The environment is the machine and server that hold your code, credentials, and provider
        CLIs. Your desktop, browser, or phone is only a client: previews run on the environment, not
        on the client.
      </T>
    ),
  },
  pullRequest: {
    title: <T>Link a pull request</T>,
    summary: <T>When the work is ready, link a pull request from the thread.</T>,
    detail: (
      <T>
        A thread can carry a linked PR so review and follow-up stay with the work history that
        produced it. Linking a PR is optional: scratch threads and local-only changes are fine too.
      </T>
    ),
  },
};

const CONCEPT_COPY: Record<
  MentalModelConcept,
  { readonly label: ReactNode; readonly meaning: ReactNode }
> = {
  environment: {
    label: <T>Environment</T>,
    meaning: <T>The server and machine that hold your code and agent CLIs.</T>,
  },
  project: {
    label: <T>Project</T>,
    meaning: <T>A folder on an environment that a thread works in.</T>,
  },
  workspace: {
    label: <T>Workspace</T>,
    meaning: <T>The project folder or worktree where edits happen.</T>,
  },
  thread: {
    label: <T>Thread</T>,
    meaning: <T>The durable conversation and work history for one task.</T>,
  },
  turn: {
    label: <T>Turn</T>,
    meaning: <T>One prompt and the agent's response cycle.</T>,
  },
  provider: {
    label: <T>Provider</T>,
    meaning: <T>The coding agent that acts on your prompt.</T>,
  },
};

function subscribe(onStoreChange: () => void): () => void {
  return subscribeLocalStorageKey(TOUR_STORAGE_KEY, onStoreChange);
}

const getSnapshot = () => getTourStorage()?.getItem(TOUR_STORAGE_KEY) ?? null;
const getServerSnapshot = () => null;

export interface MentalModelTourProps {
  /** Show only on the user's first thread; the host owns that decision. */
  readonly isFirstThread: boolean;
  /** True once a user prompt has a completed agent run and reply. */
  readonly basicTurnCompleted?: boolean;
  /** Called after the user skips or completes the tour, so the host can stop observing state. */
  readonly onClose?: () => void;
}

/**
 * A non-modal card that teaches the six mental-model concepts through six optional actions.
 * It never overlays the app, steals focus, or gates a feature; every close path persists.
 */
export function MentalModelTour({
  isFirstThread,
  basicTurnCompleted = false,
  onClose,
}: MentalModelTourProps) {
  const gt = useGT();
  const serialized = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const progress = useMemo(
    () => parseTourProgress(serialized) ?? INITIAL_TOUR_PROGRESS,
    [serialized],
  );
  const [expanded, setExpanded] = useState(false);

  if (!shouldShowTour({ isFirstThread, progress })) return null;

  const stepIndex = Math.min(Math.max(progress.stepIndex, 0), TOUR_STEPS.length - 1);
  const step = TOUR_STEPS[stepIndex]!;
  const copy = STEP_COPY[step.id];
  const isLastStep = stepIndex === TOUR_STEPS.length - 1;

  const update = (event: TourEvent) => {
    const next = reduceTourProgress(progress, event);
    writeTourProgress(getTourStorage(), next);
    setExpanded(false);
    if (next.status !== "active") onClose?.();
  };

  return (
    <aside
      data-mental-model-tour=""
      data-tour-step={step.id}
      role="region"
      aria-label={gt`Guided tour`}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        update({ type: "dismiss" });
      }}
      className={cn(
        "fixed right-4 bottom-4 z-50 w-[min(22rem,calc(100vw-2rem))] rounded-xl border border-border",
        "bg-popover p-4 text-popover-foreground shadow-lg",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted-foreground">
            <T>First thread · a quick tour</T>
          </p>
          <h2 className="mt-1 text-sm font-semibold text-foreground">{copy.title}</h2>
        </div>
        <Button
          size="icon-micro"
          variant="ghost-muted"
          aria-label={gt`Close tour`}
          onClick={() => update({ type: "dismiss" })}
        >
          <X aria-hidden />
        </Button>
      </div>

      <p className="mt-2 text-sm text-muted-foreground" aria-live="polite">
        {copy.summary}
      </p>

      <button
        type="button"
        aria-expanded={expanded}
        aria-controls="mental-model-tour-detail"
        onClick={() => setExpanded((current) => !current)}
        className="mt-3 inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-primary hover:underline"
      >
        <ChevronDown
          aria-hidden
          className={cn("size-3.5 transition-transform", expanded && "rotate-180")}
        />
        <T>Why this matters</T>
      </button>

      {expanded ? (
        <div id="mental-model-tour-detail" className="mt-2 space-y-2 text-xs text-muted-foreground">
          <p>{copy.detail}</p>
          <ul className="space-y-1 border-t border-border/60 pt-2">
            {step.concepts.map((concept) => (
              <li key={concept}>
                <span className="font-medium text-foreground">{CONCEPT_COPY[concept].label}</span>
                {" — "}
                {CONCEPT_COPY[concept].meaning}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {basicTurnCompleted ? (
        <div
          data-tour-delegate=""
          className="mt-3 flex gap-2 rounded-lg bg-accent/50 p-2 text-xs text-foreground"
        >
          <Sparkles aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <p>
            <T>
              Ready for parallel work? <code>delegate_task</code> starts a subagent on another
              provider or in an isolated worktree.
            </T>
          </p>
        </div>
      ) : null}

      <div className="mt-4 flex items-center justify-between gap-2">
        <Button size="compact" variant="ghost-muted" onClick={() => update({ type: "dismiss" })}>
          <T>Skip tour</T>
        </Button>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground" aria-label={gt`Tour progress`}>
            {stepIndex + 1}/{TOUR_STEPS.length}
          </span>
          {stepIndex > 0 ? (
            <Button
              size="compact"
              variant="outline"
              onClick={() => update({ type: "back" })}
              aria-label={gt`Previous tour step`}
            >
              <ArrowLeft aria-hidden />
            </Button>
          ) : null}
          <Button
            size="compact"
            onClick={() => update({ type: isLastStep ? "complete" : "advance" })}
          >
            {isLastStep ? <T>Done</T> : <T>Next</T>}
            {isLastStep ? null : <ArrowRight aria-hidden />}
          </Button>
        </div>
      </div>
    </aside>
  );
}
