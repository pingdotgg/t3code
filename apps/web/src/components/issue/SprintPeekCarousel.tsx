import type { IssueCandidatesTarget, IssueListTarget } from "@t3tools/client-runtime/state/issues";
import type {
  AzureDevOpsIssueFilters,
  AzureDevOpsIterationTeam,
  AzureDevOpsTeamIteration,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon, ListIcon, Undo2Icon } from "lucide-react";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { useIssueFilterCandidates, useIssueList } from "~/state/issues";

import { endedIteration } from "./IssueListFilterPickers.logic";
import { SprintDayBar } from "./SprintDayBar";

import {
  countSprintEntries,
  resolveSprintPeek,
  sprintEndDay,
  sprintFilters,
  sprintItemCount,
  sprintPathName,
  type SprintPeekUnavailable,
} from "./sprintPeek.logic";

export interface SprintPeek {
  /**
   * The sprint picked in the carousel; null for what the board shows by default, the current
   * sprint under the current-sprint filter and all work without it.
   */
  readonly path: string | null;
  /** The team the shown pick was made for, so the board's own guess at a team cannot move it. */
  readonly teamId: string | null;
  readonly setPath: (path: string | null, teamId: string | undefined) => void;
}

/**
 * Which sprint the board peeks at. Held in component state, not the URL or the saved filters,
 * so every visit opens as the filters say; a pick made for another current-sprint team, or
 * before that filter was turned on or off, or for another sprint chosen in the filters, does
 * not carry over.
 */
export function useSprintPeek(
  filterTeamId: string | undefined,
  chosenPath?: string | undefined,
): SprintPeek {
  const [picked, setPicked] = useState<{
    teamId: string;
    path: string;
    byFilter: boolean;
    chosenPath: string | undefined;
  } | null>(null);
  const shown =
    picked !== null &&
    (filterTeamId === undefined
      ? !picked.byFilter && picked.chosenPath === chosenPath
      : picked.byFilter && picked.teamId === filterTeamId)
      ? picked
      : null;
  return {
    path: shown?.path ?? null,
    teamId: shown?.teamId ?? null,
    setPath: (path, teamId) =>
      setPicked(
        path === null || teamId === undefined
          ? null
          : { teamId, path, byFilter: filterTeamId !== undefined, chosenPath },
      ),
  };
}

/**
 * The listing filters for the board: the peeked sprint's path, else the page's own filters.
 * A peek stands in for a sprint chosen in the filters too, as the carousel peeks around it.
 */
export function peekedFilters(
  filters: AzureDevOpsIssueFilters | undefined,
  peek: SprintPeek,
): AzureDevOpsIssueFilters | undefined {
  return peek.path === null ? filters : sprintFilters(filters, peek.path);
}

function retarget(
  targets: ReadonlyArray<IssueListTarget>,
  sprint: AzureDevOpsTeamIteration | null,
) {
  if (sprint === null) return [];
  return targets.map((target) => ({
    ...target,
    input: { ...target.input, azureDevOps: sprintFilters(target.input.azureDevOps, sprint.path) },
  }));
}

function isEditable(target: EventTarget) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || target.closest("input, textarea, select") !== null)
  );
}

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The side the sprint being moved to comes in from. */
export type SlideFrom = "left" | "right";

type SlideDocument = Document & {
  startViewTransition?: (update: () => void) => {
    readonly finished: Promise<void>;
    readonly ready: Promise<void>;
    readonly updateCallbackDone: Promise<void>;
  };
};

// The transition running now, so an older one ending does not clear a newer one's side.
let slideRun = 0;

/**
 * Runs `update`, which puts another sprint on the board, as a card dealt off a stack: the shown
 * card slides off away from `from` and sinks, and the new one rises from behind, from `from`.
 * A view transition overlaps the two (see `index.css`); without one the new card still rises.
 * Under reduced motion the sprint just swaps.
 */
export function slideSprint(card: HTMLElement | null, from: SlideFrom, update: () => void) {
  if (card === null || reducedMotion()) {
    update();
    return;
  }
  const doc = document as SlideDocument;
  if (typeof doc.startViewTransition === "function") {
    const run = ++slideRun;
    const root = document.documentElement;
    root.dataset.sprintSlide = from;
    const transition = doc.startViewTransition(() => flushSync(update));
    transition.ready.catch(() => {});
    transition.updateCallbackDone.catch(() => {});
    void transition.finished
      .catch(() => {})
      .finally(() => {
        if (run === slideRun) delete root.dataset.sprintSlide;
      });
    return;
  }
  update();
  const side = from === "right" ? 1 : -1;
  card.animate(
    [
      {
        transform: `translate(${side * 5}%, 14px) scale(0.93)`,
        opacity: 0.2,
      },
      { transform: "none", opacity: 1 },
    ],
    { duration: 400, delay: 40, fill: "backwards", easing: "cubic-bezier(0.3, 0.9, 0.35, 1.08)" },
  );
}

/** Which side `target` comes in from, seen from `shown`: earlier sprints sit to the left. */
export function slideSide(
  shown: AzureDevOpsTeamIteration | null | undefined,
  target: AzureDevOpsTeamIteration | null,
): SlideFrom {
  if (!shown || !target || !shown.startDate || !target.startDate) return "left";
  return target.startDate < shown.startDate ? "left" : "right";
}

/**
 * The board as a carousel of sprints: the shown sprint fills it, and thin slivers at the edges
 * peek at the previous and next sprints. A sliver or Alt+←/→ slides to that sprint. Without the
 * current-sprint filter the board's own team supplies the sprints, and the board starts on all
 * work with the previous and the current sprint at its edges.
 */
export function SprintPeekCarousel(props: {
  /** The current-sprint filter's team. */
  readonly team: AzureDevOpsIterationTeam | undefined;
  /** The team the board is laid out for, by name, used without the current-sprint filter. */
  readonly boardTeam: string | null;
  /** A sprint chosen in the filters, which the board shows instead of all work. */
  readonly iterationPath: string | undefined;
  readonly scopes: ReadonlyArray<IssueCandidatesTarget>;
  /** The board's own listing, which the slivers re-ask for their sprints to count them. */
  readonly targets: ReadonlyArray<IssueListTarget>;
  readonly peek: SprintPeek;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const boardRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  // A switch can remove what had focus (a sliver at the end, a card of the old sprint, the
  // way-back button), so focus stays in the carousel and Alt+arrows keep working.
  const keepFocus = () =>
    requestAnimationFrame(() => {
      const section = sectionRef.current;
      if (section && !section.contains(document.activeElement)) {
        section.focus({ preventScroll: true });
      }
    });
  const [announcement, setAnnouncement] = useState("");
  // The day the board opened, for whether the shown sprint has ended.
  const [openedOn] = useState(() => new Date());
  const adoScopes = props.scopes.filter(({ input }) => input.tracker === "azure-devops");
  const candidates = useIssueFilterCandidates(adoScopes);
  // The schedules are keyed by team id; the board's picker names its team. A pick holds on to
  // its own team, so a board that guesses another team from the picked sprint's rows keeps it.
  const resolved = resolveSprintPeek({
    teams: candidates.azureDevOps?.iterationTeams,
    teamIterations: candidates.azureDevOps?.teamIterations,
    filterTeam: props.team,
    boardTeam: props.boardTeam,
    pinnedTeamId: props.peek.teamId,
    chosenPath: props.team === undefined ? props.iterationPath : undefined,
    peekPath: props.peek.path,
    today: openedOn,
  });
  const mode = resolved.mode;
  const team = "team" in resolved ? resolved.team : undefined;
  const peekWindow = "window" in resolved ? resolved.window : null;
  const unavailable =
    "unavailable" in resolved && adoScopes.length > 0 && !candidates.isPending
      ? unavailableText(gt, resolved.unavailable)
      : null;

  // One layout whether or not there are slivers, so the board is not remounted when they arrive.
  const goTo = (sprint: AzureDevOpsTeamIteration | null, from: SlideFrom) => {
    const isCurrent = sprint !== null && sprint.path === peekWindow?.current?.path;
    slideSprint(boardRef.current, from, () => {
      // The sprint the filters list anyway is no pick; any other sprint is.
      props.peek.setPath(
        sprint === null || sprint.path === peekWindow?.listed?.path ? null : sprint.path,
        team?.id,
      );
      setAnnouncement(
        sprint === null
          ? gt`Showing all work`
          : isCurrent
            ? gt`Showing the current sprint, ${{ sprint: sprint.name }}`
            : gt`Showing ${{ sprint: sprint.name }}`,
      );
      keepFocus();
    });
  };
  const goPrevious = () => {
    if (peekWindow?.previous) goTo(peekWindow.previous, "left");
  };
  const goNext = () => {
    if (peekWindow?.next) goTo(peekWindow.next, "right");
  };
  const backToCurrent = () => {
    if (mode === "chosen" && peekWindow?.listed) {
      goTo(peekWindow.listed, slideSide(peekWindow.shown, peekWindow.listed));
    } else if (peekWindow?.current) {
      goTo(peekWindow.current, slideSide(peekWindow.shown, peekWindow.current));
    } else {
      props.peek.setPath(null, undefined);
      keepFocus();
      setAnnouncement(gt`Showing the current sprint`);
    }
  };
  const showAll = () => goTo(null, "left");

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (isEditable(event.target)) return;
    event.preventDefault();
    if (event.key === "ArrowLeft") goPrevious();
    else goNext();
  };

  // Which sprint is on the board, in words: "Sprint 9 · current · ends 4 Dec", or "All work".
  const shown = peekWindow?.shown;
  const endDay = shown ? sprintEndDay(shown.finishDate) : null;
  // A finish day already past reads "ended", by the check the current-sprint filter uses.
  const ended = shown
    ? endedIteration(
        { name: shown.name, currentIteration: { name: shown.name, finishDate: shown.finishDate } },
        openedOn,
      )
    : null;
  const shownLabel =
    peekWindow === null
      ? mode === "chosen" && props.iterationPath !== undefined
        ? sprintPathName(props.iterationPath)
        : null
      : shown === null || shown === undefined
        ? gt`All work`
        : [
            shown.name,
            ...(peekWindow.isCurrent ? [gt`current`] : []),
            ...(ended !== null
              ? [gt`ended ${{ day: ended.endedOn }}`]
              : endDay === null
                ? []
                : [gt`ends ${{ day: endDay }}`]),
          ].join(" · ");
  // With a sprint chosen in the filters the way back is to it; else to the current sprint,
  // which under the filter may be a pick when the reported one has gone stale.
  const backTo = mode === "chosen" ? (peekWindow?.listed ?? null) : null;
  const offersBack =
    mode === "chosen"
      ? props.peek.path !== null
      : peekWindow === null
        ? props.peek.path !== null
        : shown !== null && !peekWindow.isCurrent && peekWindow.current !== null;

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label={team ? gt`Sprint board` : undefined}
      className="flex flex-col gap-3 outline-none"
      onKeyDown={onKeyDown}
    >
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <div className="flex items-stretch gap-2">
        {team && peekWindow?.previous ? (
          <PeekSliver
            sprint={peekWindow.previous}
            isCurrent={peekWindow.previous.path === peekWindow.current?.path}
            side="previous"
            team={team}
            targets={props.targets}
            onPeek={goPrevious}
          />
        ) : null}
        <div ref={boardRef} data-sprint-card className="flex min-w-0 flex-1 flex-col gap-3">
          {shownLabel !== null || offersBack || unavailable !== null ? (
            <div className="flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-none">
              {shownLabel === null ? null : (
                <span data-sprint-shown className="font-medium text-foreground">
                  {shownLabel}
                </span>
              )}
              {shown ? <SprintDayBar sprint={shown} now={openedOn.getTime()} /> : null}
              {unavailable === null ? null : (
                <span data-sprint-unavailable className="text-muted-foreground">
                  {unavailable}
                </span>
              )}
              {offersBack ? (
                <Button size="xs" variant="outline" onClick={backToCurrent}>
                  <Undo2Icon aria-hidden className="size-3.5" />
                  {backTo === null
                    ? gt`Back to current sprint`
                    : gt`Back to ${{ sprint: backTo.name }}`}
                </Button>
              ) : null}
              {mode === "all" && props.peek.path !== null ? (
                <Button size="xs" variant="outline" onClick={showAll}>
                  <ListIcon aria-hidden className="size-3.5" />
                  {gt`Show all`}
                </Button>
              ) : null}
            </div>
          ) : null}
          {props.children}
        </div>
        {team && peekWindow?.next ? (
          <PeekSliver
            sprint={peekWindow.next}
            isCurrent={peekWindow.next.path === peekWindow.current?.path}
            side="next"
            team={team}
            targets={props.targets}
            onPeek={goNext}
          />
        ) : team && peekWindow ? (
          <NoNextSprint />
        ) : null}
      </div>
    </section>
  );
}

/** Why the board has no slivers, in a few words. */
function unavailableText(gt: ReturnType<typeof useGT>, reason: SprintPeekUnavailable): string {
  switch (reason.kind) {
    case "noSchedules":
      return gt`Sprint switcher unavailable: Azure DevOps sent no sprint schedules`;
    case "noTeam":
      return reason.team === null
        ? gt`Sprint switcher unavailable: no team with a current sprint`
        : gt`Sprint switcher unavailable: team ${{ team: reason.team }} not found`;
    case "noSchedule":
      return gt`Sprint switcher unavailable: no sprint schedule for team ${{ team: reason.team }}`;
    case "noCurrent":
      return gt`Sprint switcher unavailable: no current sprint for team ${{ team: reason.team }}`;
    case "chosenNotScheduled":
      return gt`Sprint switcher unavailable: ${{ sprint: reason.sprint }} is in no team's schedule`;
  }
}

/**
 * A sliver is the edge of the next card in the stack: a raised surface a little shorter than the
 * board, as if behind it, that comes forward and widens on hover as if being pulled out.
 */
const sliverClass =
  "relative flex w-[2.5%] min-w-7 max-w-10 shrink-0 flex-col items-center gap-2 overflow-hidden rounded-lg py-3";

/**
 * A thin edge of the neighbouring sprint: a chevron, its item count as a small badge, then one
 * vertical line naming it, cut short with the whole of it in the tooltip. The count is from the
 * listing the board asks once it slides there.
 */
function PeekSliver(props: {
  readonly sprint: AzureDevOpsTeamIteration;
  /** The team's current sprint, which the sliver says in words. */
  readonly isCurrent: boolean;
  readonly side: "previous" | "next";
  readonly team: AzureDevOpsIterationTeam;
  readonly targets: ReadonlyArray<IssueListTarget>;
  readonly onPeek: () => void;
}) {
  const gt = useGT();
  const { sprint, side } = props;
  const list = useIssueList(retarget(props.targets, sprint));
  const counted =
    list.answers.length > 0 && !list.isPending
      ? countSprintEntries(list.answers, props.team)
      : null;
  const n = counted === null ? null : sprintItemCount(counted.count, counted.more);
  const items = n === null ? null : n === "1" ? gt`1 item` : gt`${{ n }} items`;
  const name = props.isCurrent ? gt`${{ sprint: sprint.name }} (current)` : sprint.name;
  const label =
    items === null
      ? gt`Peek at ${{ sprint: name }}`
      : gt`Peek at ${{ sprint: name }}, ${{ items }}`;
  const tooltip = [
    sprint.name,
    ...(props.isCurrent ? [gt`Current`] : []),
    ...(items ? [items] : []),
  ].join(" · ");
  const Icon = side === "previous" ? ChevronLeftIcon : ChevronRightIcon;
  return (
    <SharedTooltipTrigger
      label={tooltip}
      side={side === "previous" ? "right" : "left"}
      render={
        <button
          type="button"
          data-sprint-peek={side}
          aria-label={label}
          aria-keyshortcuts={side === "previous" ? "Alt+ArrowLeft" : "Alt+ArrowRight"}
          onClick={props.onPeek}
          className={cn(
            sliverClass,
            "my-2 border border-border/70 bg-card text-muted-foreground shadow-sm",
            "transition-[width,max-width,margin,background-color,box-shadow,color] duration-200 ease-out motion-reduce:transition-none",
            "hover:my-0.5 hover:w-[4%] hover:max-w-14 hover:bg-accent hover:text-foreground hover:shadow-md",
            "focus-visible:my-0.5 focus-visible:w-[4%] focus-visible:max-w-14 focus-visible:outline-2 focus-visible:outline-ring",
          )}
        />
      }
    >
      <Icon aria-hidden className="size-4 shrink-0" />
      {n === null ? null : (
        <span
          aria-hidden
          className="shrink-0 rounded-full bg-muted px-1 text-3xs leading-4 tabular-nums text-muted-foreground"
        >
          {n}
        </span>
      )}
      <span className="sticky top-3 max-h-56 min-h-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs leading-none [writing-mode:vertical-rl]">
        <span className="font-medium text-foreground/80">{sprint.name}</span>
        {props.isCurrent ? (
          <>
            <span className="opacity-50"> · </span>
            <span className="text-3xs font-semibold uppercase tracking-wide">{gt`Current`}</span>
          </>
        ) : null}
      </span>
    </SharedTooltipTrigger>
  );
}

/** Where the next sprint's sliver goes when the schedule has none yet, so the edge is not bare. */
function NoNextSprint() {
  const gt = useGT();
  const text = gt`No next sprint yet`;
  return (
    <SharedTooltipTrigger
      label={text}
      side="left"
      render={
        <div
          data-sprint-peek="none"
          role="note"
          aria-label={text}
          className={cn(
            sliverClass,
            "my-2 cursor-not-allowed border border-dashed border-border/70 text-muted-foreground/70",
          )}
        />
      }
    >
      <ChevronRightIcon aria-hidden className="size-4 shrink-0 opacity-50" />
      <span className="sticky top-3 max-h-56 min-h-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs leading-none [writing-mode:vertical-rl]">
        {text}
      </span>
    </SharedTooltipTrigger>
  );
}
