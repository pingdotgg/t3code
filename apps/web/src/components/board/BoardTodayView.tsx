import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  BoardCardId,
  type BoardCardSummary,
  EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useLocale, useMessages } from "gt-react";
import { boardWeeklyReport } from "@t3tools/contracts";
import {
  BotIcon,
  CalendarClockIcon,
  CheckIcon,
  ChevronRightIcon,
  ClipboardCheckIcon,
  CopyIcon,
  ListOrderedIcon,
  ListTodoIcon,
  MessageSquareIcon,
  PlayIcon,
  RefreshCwIcon,
  ReplyIcon,
  StepForwardIcon,
  TriangleAlertIcon,
  Undo2Icon,
  UserRoundIcon,
} from "lucide-react";
import { type ReactNode, type Ref, useEffect, useRef, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { displayThreadTitle } from "../../lib/threadTitle";
import { cn } from "../../lib/utils";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import {
  type EnvironmentBoardCard,
  type EnvironmentBoardModule,
  mutateBoard,
} from "../../state/board";
import { useThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { dayKey, daysUntil, parseDayKey } from "./board.logic";
import {
  agentAddedTasks,
  finishedDelta,
  followUpsOf,
  pastDays,
  staleMinutes,
  summaryOfCompletion,
  unlockLeaders,
} from "./boardOverview.logic";
import { finishedBy } from "./boardTasks.logic";
import {
  type TodayAction,
  type TodayItem,
  type TodayMemory,
  type ThreadActivity,
  applyBrief,
  briefHint,
  lastSevenDays,
  mergeTodayList,
  planToday,
  requirementProgress,
  tasksOf,
  upcomingDue,
} from "./boardTasks.logic";
import { ProjectDot } from "./BoardCardItem";
import {
  ACTION_ICON,
  ACTION_TINT,
  DueChip,
  ProgressBar,
  StepDots,
  WAITING_SWATCH,
} from "./boardMarks";
import { weekStart as weekStartOf } from "./boardTimeline.logic";
import { cardKeyString } from "./boardUiStore";
import { useStartCardThread } from "./useStartCardThread";

type KeyedCard = EnvironmentBoardCard & { readonly key: string };

const TodayViewSchema = Schema.Literals(["today", "week"]);

const TodayMemorySchema = Schema.NullOr(
  Schema.Struct({
    day: Schema.String,
    keys: Schema.Array(Schema.String),
    actions: Schema.Record(
      Schema.String,
      Schema.Literals(["review", "answer", "do", "start", "continue"]),
    ),
  }),
);

/**
 * The summaries of the cards delivered in the look back, by card key; null while one loads. The
 * server answers one card at a time, so this gathers those answers. A family needs a primitive
 * key: the cards as JSON pairs of environment and card id.
 */
const deliverySummariesAtom = Atom.family((cardsJson: string) =>
  Atom.make((get) => {
    const pairs = JSON.parse(cardsJson) as ReadonlyArray<readonly [string, string]>;
    return new Map(
      pairs.map(([environment, card]) => {
        const environmentId = EnvironmentId.make(environment);
        const cardId = BoardCardId.make(card);
        const result = get(
          serverEnvironment.boardCardSummaries({ environmentId, input: { cardId } }),
        );
        const summaries: ReadonlyArray<BoardCardSummary> | null =
          AsyncResult.getOrElse(result, () => null)?.summaries ?? null;
        return [cardKeyString({ environmentId, cardId }), summaries] as const;
      }),
    );
  }).pipe(Atom.withLabel("board:overview:delivery-summaries")),
);

/** What a thread is doing, read for the list: asking the user, working, or neither. */
function threadActivityOf(shell: EnvironmentThreadShell | undefined): ThreadActivity {
  if (shell === undefined) return "idle";
  if (shell.hasPendingApprovals || shell.hasPendingUserInput) return "waiting";
  const status = shell.runtime?.status;
  return status === "running" || status === "waiting" ? "working" : "idle";
}

function Section({
  title,
  count,
  hint,
  ref,
  className,
  children,
}: {
  readonly title: string;
  readonly count?: number | undefined;
  readonly hint?: ReactNode;
  /** A section a number above leads to: it takes focus when the number is clicked. */
  readonly ref?: Ref<HTMLElement>;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <section
      ref={ref}
      tabIndex={ref === undefined ? undefined : -1}
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2 px-0.5 text-xs">
        <h3 className="min-w-0 truncate font-medium text-foreground">{title}</h3>
        {count !== undefined ? (
          <span className="rounded-full bg-secondary px-1.5 text-2xs text-muted-foreground tabular-nums">
            {count}
          </span>
        ) : null}
        <span className="flex-1" />
        {hint !== undefined ? (
          <span className="min-w-0 truncate text-2xs text-muted-foreground">{hint}</span>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/**
 * The board's first page: what to do today. Four numbers lead to the cards under them: the day's
 * work in order, each with its own button and ticked off as it gets done, agents at work,
 * requirements, due dates, what to do first, and what agents added. Looking back (the last seven
 * days' deliveries and what they left open) is one switch away.
 */
export function BoardTodayView({
  briefEnabled,
  modules,
  cards,
  boardCards,
  projects,
  onOpenCard,
  onOpenThread,
  onShowBoard,
  now,
}: {
  /** A model orders the list; off, the board's own order stands. */
  readonly briefEnabled: boolean;
  readonly modules: ReadonlyArray<EnvironmentBoardModule>;
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  /** Every card, filter or not: what a shown task waits on may sit outside the filter. */
  readonly boardCards?: ReadonlyArray<EnvironmentBoardCard>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
  readonly onOpenThread: (ref: ScopedThreadRef) => void;
  readonly onShowBoard: () => void;
  readonly now: Date;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const shells = useThreadShells();
  const startCardThread = useStartCardThread(onOpenThread);
  const today = dayKey(now);
  // The look back's filters: a day picked on the chart (today, coming from "Done today") and who
  // finished the work.
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [who, setWho] = useState<"agent" | "user" | null>(null);
  const [openUnlock, setOpenUnlock] = useState<string | null>(null);
  const todayRef = useRef<HTMLElement>(null);
  const runningRef = useRef<HTMLElement>(null);
  const dueRef = useRef<HTMLElement>(null);
  const followUpsRef = useRef<HTMLElement>(null);
  const reveal = (section: HTMLElement | null) => {
    section?.scrollIntoView({ block: "start" });
    section?.focus({ preventScroll: true });
  };
  const [view, setView] = useLocalStorage<"today" | "week", "today" | "week">(
    "t3code:board:today-view",
    "today",
    TodayViewSchema,
  );
  const [memory, setMemory] = useLocalStorage<TodayMemory | null, unknown>(
    "t3code:board:today-list",
    null,
    TodayMemorySchema as Schema.Codec<TodayMemory | null, unknown>,
  );

  const everyKeyed: Array<KeyedCard> = (boardCards ?? cards).map((card) => ({
    ...card,
    key: cardKeyString({ environmentId: card.environmentId, cardId: card.id }),
  }));
  const keyed: Array<KeyedCard> = cards.map((card) => ({
    ...card,
    key: cardKeyString({ environmentId: card.environmentId, cardId: card.id }),
  }));
  const live = keyed.filter((card) => card.archivedAt === null);
  const byKey = new Map(keyed.map((card) => [card.key, card]));
  const shellByKey = new Map(shells.map((shell) => [`${shell.environmentId}|${shell.id}`, shell]));
  const activitiesOf = (card: EnvironmentBoardCard) =>
    card.threadIds.map((threadId) =>
      threadActivityOf(shellByKey.get(`${card.environmentId}|${threadId}`)),
    );
  const parentOf = (card: EnvironmentBoardCard) =>
    card.parentCardId === null
      ? null
      : (keyed.find(
          (entry) => entry.environmentId === card.environmentId && entry.id === card.parentCardId,
        ) ?? null);
  // A sub-requirement counts as a requirement; its name says which one it is part of.
  const partOf = (card: EnvironmentBoardCard) => {
    const whole =
      card.partOfCardId === null
        ? undefined
        : everyKeyed.find(
            (entry) => entry.environmentId === card.environmentId && entry.id === card.partOfCardId,
          );
    return whole === undefined ? null : (
      <span className="font-normal text-muted-foreground">
        {" · "}
        {gt("part of {title}", { title: whole.title })}
      </span>
    );
  };
  const projectOf = (card: EnvironmentBoardCard) =>
    card.projectId === null
      ? null
      : (projects.find(
          (project) =>
            project.environmentId === card.environmentId && project.id === card.projectId,
        ) ?? null);

  // Each environment plans its own cards; ids only mean something inside one board.
  const environmentIds = [...new Set(live.map((card) => card.environmentId))];
  const plans = environmentIds.map((environmentId) =>
    planToday({
      cards: keyed.filter((card) => card.environmentId === environmentId),
      context: everyKeyed.filter((card) => card.environmentId === environmentId),
      today,
      threadActivity: activitiesOf,
    }),
  );
  // The day's brief orders the first board's list; another board keeps the board's own order.
  const briefEnvironment = environmentIds[0] ?? null;
  const briefPlan = briefEnabled ? (plans[0] ?? null) : null;
  const [refreshBrief, setRefreshBrief] = useState(false);
  const [copied, setCopied] = useState(false);
  const briefQuery = useEnvironmentQuery(
    briefEnvironment === null || briefPlan === null
      ? null
      : serverEnvironment.boardBrief({
          environmentId: briefEnvironment,
          input: {
            day: today,
            locale,
            candidates: briefPlan.candidates.slice(0, 15).map((item) => ({
              cardId: item.card.id,
              action: item.action,
              hint: briefHint(item.reason),
            })),
            ...(refreshBrief ? { refresh: true } : {}),
          },
        }),
  );
  // While a new set of candidates is asked about, the last answer keeps the list where it was.
  const [lastBrief, setLastBrief] = useState<typeof briefQuery.data>(null);
  if (briefQuery.data !== null && briefQuery.data !== lastBrief) setLastBrief(briefQuery.data);
  // A refresh is asked for once; its answer puts the list back on the cached brief.
  if (refreshBrief && briefQuery.data !== null) setRefreshBrief(false);
  const briefResult = briefQuery.data ?? lastBrief;
  const brief = briefResult?.brief?.day === today ? briefResult.brief : null;
  const briefWaiting = briefQuery.data === null && briefQuery.error === null && briefPlan !== null;
  const ordered = plans.map((plan, index) => (index === 0 ? applyBrief(plan, brief) : plan));
  const planned = ordered.flatMap((plan) => plan.items);
  const more = ordered.flatMap((plan) => plan.more);
  const merged = mergeTodayList(memory, today, planned, (key) => byKey.get(key));
  const mergedMemoryKey = JSON.stringify(merged.memory);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remembers the morning's list in local storage so handled items stay ticked off in place
  useEffect(() => {
    if (JSON.stringify(memory) !== mergedMemoryKey) setMemory(JSON.parse(mergedMemoryKey));
  }, [memory, mergedMemoryKey, setMemory]);
  const leftCount = merged.entries.filter((entry) => !entry.handled).length;

  const running = live.filter(
    (card) =>
      card.column !== "done" &&
      activitiesOf(card).includes("working") &&
      tasksOf(live, card.id).length === 0,
  );
  const requirements = live
    .filter(
      (card) =>
        card.parentCardId === null &&
        card.column !== "done" &&
        live.some(
          (task) => task.environmentId === card.environmentId && task.parentCardId === card.id,
        ),
    )
    .toSorted((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999"));
  const due = upcomingDue(live, today);
  // A requirement is done when its tasks are: counting it too would count the work twice.
  const requirementKeys = new Set(
    keyed.flatMap((card) =>
      card.parentCardId === null
        ? []
        : [cardKeyString({ environmentId: card.environmentId, cardId: card.parentCardId })],
    ),
  );
  const doneToday = keyed.filter(
    (card) =>
      !requirementKeys.has(card.key) &&
      card.column === "done" &&
      card.completedAt !== null &&
      dayKey(new Date(card.completedAt)) === today,
  ).length;
  const overdue = due.filter((card) => daysUntil(card.dueDate ?? today, today) < 0).length;
  const leaders = unlockLeaders(live, 3, everyKeyed);
  const added = agentAddedTasks(live);

  const handledLabel = (action: TodayAction, card: EnvironmentBoardCard) => {
    // However it got handled, a finished card reads as done.
    if (card.column === "done") return gt("Done", { $context: "a task the user finished today" });
    switch (action) {
      case "review":
        return gt("Checked");
      case "answer":
        return gt("Answered");
      case "do":
        return gt("Done", { $context: "a task the user finished today" });
      case "start":
        return gt("Started");
      case "continue":
        return gt("Picked up");
    }
  };
  const reasonText = (item: TodayItem<KeyedCard>): ReactNode => {
    const { reason } = item;
    switch (reason.kind) {
      case "overdue":
        return (
          <span className="text-destructive-foreground">
            {gt("{count} days overdue", { count: reason.days })}
          </span>
        );
      case "dueSoon":
        return (
          <span className="text-destructive-foreground">
            {reason.days === 0
              ? gt("Due today", { $context: "today's list" })
              : reason.days === 1
                ? gt("Due tomorrow", { $context: "today's list" })
                : gt("Due in {count} days", { count: reason.days })}
          </span>
        );
      case "unblocked":
        return gt("What it waited on is done");
      case "stopped":
        return gt("The agent stopped without finishing; see what it did");
      case "asking":
        return gt("The agent is waiting for your answer");
      case "brief":
        return reason.text;
      case "none":
        return null;
    }
  };

  const firstThread = (card: EnvironmentBoardCard, wanted?: ThreadActivity) => {
    const threadId =
      card.threadIds.find(
        (id) =>
          wanted === undefined ||
          threadActivityOf(shellByKey.get(`${card.environmentId}|${id}`)) === wanted,
      ) ?? card.threadIds[0];
    return threadId === undefined ? null : scopeThreadRef(card.environmentId, threadId);
  };

  const act = (item: TodayItem<KeyedCard>) => {
    const { card } = item;
    if (item.action === "answer" || item.action === "continue") {
      const ref = firstThread(card, item.action === "answer" ? "waiting" : undefined);
      if (ref !== null) return onOpenThread(ref);
    }
    if (item.action === "start") {
      const project = projectOf(card);
      // Without a project the card has to say where the work happens; its panel asks.
      if (project !== null) return void startCardThread(card, project.id, cards);
    }
    onOpenCard(card);
  };

  const actionButton = (item: TodayItem<KeyedCard>, primary: boolean) => {
    const variant = primary ? "default" : "outline";
    switch (item.action) {
      case "review":
        return (
          <Button size="xs" variant={variant} onClick={() => act(item)}>
            <ClipboardCheckIcon />
            {gt("Check")}
          </Button>
        );
      case "answer":
        return (
          <Button size="xs" variant={variant} onClick={() => act(item)}>
            <ReplyIcon />
            {gt("Answer")}
          </Button>
        );
      case "do":
        return (
          <Button size="xs" variant={variant} onClick={() => act(item)}>
            {gt("Open")}
          </Button>
        );
      case "start":
        return (
          <Button size="xs" variant={variant} onClick={() => act(item)}>
            <PlayIcon />
            {gt("Start agent")}
          </Button>
        );
      case "continue":
        return (
          <Button size="xs" variant={variant} onClick={() => act(item)}>
            <StepForwardIcon />
            {gt("Pick up")}
          </Button>
        );
    }
  };

  const firstOpen = merged.entries.findIndex((entry) => !entry.handled);
  const briefLine =
    briefPlan === null || briefPlan.candidates.length === 0 ? undefined : (
      <span className="flex items-center gap-1">
        <ListOrderedIcon className="size-3" />
        {briefWaiting || refreshBrief
          ? gt("Ordering today's list…")
          : brief !== null
            ? gt("Ordered by AI at {time}", {
                time: new Date(brief.generatedAt).toLocaleTimeString(locale, {
                  hour: "numeric",
                  minute: "2-digit",
                }),
              })
            : (briefResult?.error ?? briefQuery.error ?? gt("In the board's order"))}
        <button
          type="button"
          disabled={refreshBrief}
          onClick={() => setRefreshBrief(true)}
          aria-label={gt("Order today's list again")}
          className="cursor-pointer rounded p-0.5 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-default disabled:opacity-50"
        >
          <RefreshCwIcon className={cn("size-3", refreshBrief && "animate-spin")} />
        </button>
      </span>
    );
  const todayList = (
    <Section ref={todayRef} title={gt("My turn today")} count={leftCount} hint={briefLine}>
      <div className="rounded-xl border border-primary/25 bg-linear-to-br from-primary/8 to-card to-70% px-1.5 py-1">
        {merged.entries.length === 0 ? (
          <p className="px-2.5 py-3 text-sm text-muted-foreground">
            {gt("Nothing waits on you. Agents are on what is running.")}
          </p>
        ) : (
          <ol className="flex flex-col">
            {merged.entries.map((entry, index) => {
              const { card } = entry.item;
              const parent = parentOf(card);
              const { reason: why } = entry.item;
              // A due date shows as its chip; any other reason is a line under the title.
              const dueDate =
                why.kind === "overdue" || why.kind === "dueSoon"
                  ? (card.dueDate ?? parent?.dueDate ?? null)
                  : null;
              const reason = dueDate === null ? reasonText(entry.item) : null;
              const ActionIcon = ACTION_ICON[entry.item.action];
              return (
                <li
                  key={card.key}
                  className={cn(
                    "grid grid-cols-[1.5rem_minmax(0,1fr)_auto_auto] items-center gap-x-2.5 px-2 py-2",
                    index > 0 && "border-t border-primary/12",
                  )}
                >
                  {entry.handled ? (
                    <span className="grid size-6 place-items-center rounded-lg bg-success/15 text-success">
                      <CheckIcon className="size-3.5" strokeWidth={3} />
                    </span>
                  ) : (
                    <span
                      className={cn(
                        "grid size-6 place-items-center rounded-lg",
                        ACTION_TINT[entry.item.action],
                      )}
                    >
                      <ActionIcon aria-hidden className="size-3.5" />
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => onOpenCard(card)}
                    className="min-w-0 cursor-pointer text-left outline-none focus-visible:underline"
                  >
                    <span
                      className={cn(
                        "block truncate text-sm font-medium",
                        entry.handled && "font-normal text-muted-foreground line-through",
                      )}
                    >
                      {card.title}
                      {entry.handled ? null : partOf(card)}
                    </span>
                    {entry.handled ? null : parent !== null || reason !== null ? (
                      <span className="block truncate text-xs text-muted-foreground">
                        {parent?.title}
                        {parent !== null && reason !== null ? " · " : null}
                        {reason}
                      </span>
                    ) : null}
                  </button>
                  {dueDate !== null && !entry.handled ? (
                    <DueChip dueDate={dueDate} today={today} />
                  ) : (
                    <span />
                  )}
                  {entry.handled ? (
                    <span className="text-xs text-muted-foreground">
                      {handledLabel(entry.item.action, card)}
                    </span>
                  ) : (
                    actionButton(entry.item, index === firstOpen)
                  )}
                </li>
              );
            })}
          </ol>
        )}
        {brief !== null && brief.note.trim().length > 0 ? (
          <p className="mx-2 border-t border-primary/12 py-2 text-xs text-muted-foreground">
            {brief.note}
          </p>
        ) : null}
        {more.length > 0 ? (
          <p className="mx-2 border-t border-primary/12 py-2 text-xs text-muted-foreground">
            {gt("Also ready, no rush: {titles}.", {
              titles: more
                .slice(0, 3)
                .map((card) => `“${card.title}”`)
                .join(", "),
            })}{" "}
            <button
              type="button"
              onClick={onShowBoard}
              className="cursor-pointer text-primary outline-none hover:underline focus-visible:underline"
            >
              {gt("Open the board")}
            </button>
          </p>
        ) : null}
      </div>
    </Section>
  );

  const runningList = (
    <Section
      ref={runningRef}
      title={gt("AI at work")}
      count={running.length}
      hint={gt("Agents at work; nothing to do")}
    >
      {running.length === 0 ? (
        <p className="px-0.5 text-xs text-muted-foreground">
          {gt("No agent is working right now.")}
        </p>
      ) : (
        <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card">
          {running.map((card) => {
            const parent = parentOf(card);
            const current = card.steps.find((step) => step.status === "running")?.text ?? null;
            // Each thread at work on the card gets its own way in.
            const working = card.threadIds.filter(
              (id) => threadActivityOf(shellByKey.get(`${card.environmentId}|${id}`)) === "working",
            );
            const threadIds = working.length > 0 ? working : card.threadIds.slice(0, 1);
            // Quiet only when no working thread has moved lately; one busy thread is enough.
            const quiet = working.map((id) => {
              const updatedAt = shellByKey.get(`${card.environmentId}|${id}`)?.updatedAt;
              return updatedAt === undefined ? null : staleMinutes(updatedAt, now);
            });
            const quietFor =
              quiet.length > 0 && quiet.every((minutes) => minutes !== null)
                ? Math.min(...quiet.filter((minutes) => minutes !== null))
                : null;
            return (
              <div key={card.key} className="flex min-w-0 items-center gap-2.5 px-3 py-2">
                <span className="grid size-6 shrink-0 place-items-center rounded-lg bg-info/14 text-info-foreground">
                  <BotIcon aria-hidden className="size-3.5" />
                </span>
                <button
                  type="button"
                  onClick={() => onOpenCard(card)}
                  className="min-w-0 flex-1 cursor-pointer text-left outline-none focus-visible:underline"
                >
                  <span className="block truncate text-sm font-medium hover:underline">
                    {card.title}
                    {parent !== null ? (
                      <span className="font-normal text-muted-foreground"> · {parent.title}</span>
                    ) : null}
                  </span>
                  {current !== null ? (
                    <span className="block truncate text-xs text-info-foreground">
                      {gt("Now: {step}", { step: current })}
                    </span>
                  ) : null}
                  {quietFor !== null ? (
                    <span className="flex min-w-0 items-center gap-1 text-xs text-warning-foreground">
                      <TriangleAlertIcon aria-hidden className="size-3 shrink-0" />
                      <span className="truncate">
                        {gt("No activity for {count} minutes", { count: quietFor })}
                      </span>
                    </span>
                  ) : null}
                </button>
                <StepDots steps={card.steps} />
                {threadIds.map((threadId) => (
                  <Button
                    key={threadId}
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Open thread “{title}”", {
                      title: displayThreadTitle(
                        shellByKey.get(`${card.environmentId}|${threadId}`)?.title ?? "",
                        messages,
                      ),
                    })}
                    onClick={() => onOpenThread(scopeThreadRef(card.environmentId, threadId))}
                  >
                    <MessageSquareIcon />
                  </Button>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );

  const requirementList = (
    <Section title={gt("Requirement progress")} hint={gt("tasks done / all")}>
      {requirements.length === 0 ? (
        <p className="px-0.5 text-xs text-muted-foreground">
          {gt("No requirement with tasks yet. Open a card and add tasks to it.")}
        </p>
      ) : (
        <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card">
          {requirements.map((card) => {
            const tasks = tasksOf(
              live.filter((entry) => entry.environmentId === card.environmentId),
              card.id,
            );
            const byId = new Map(
              live
                .filter((entry) => entry.environmentId === card.environmentId)
                .map((entry) => [entry.id, entry]),
            );
            const progress = requirementProgress(tasks, byId);
            // Every task done but the requirement still open: what is left is the user's look.
            const readyToClose = progress.total > 0 && progress.done === progress.total;
            return (
              <div key={card.key} className="flex min-w-0 items-center hover:bg-accent/50">
                <button
                  type="button"
                  onClick={() => onOpenCard(card)}
                  className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1.5 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-sm">
                    <ProjectDot name={projectOf(card)?.title ?? null} className="size-2" />
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {card.title}
                      {partOf(card)}
                    </span>
                    {card.dueDate !== null ? (
                      <DueChip dueDate={card.dueDate} today={today} />
                    ) : null}
                  </span>
                  <span className="flex items-center gap-2">
                    <ProgressBar progress={progress} />
                    <span className="text-2xs text-muted-foreground tabular-nums">
                      {progress.done}/{progress.total}
                    </span>
                  </span>
                </button>
                {readyToClose ? (
                  <Button
                    size="xs"
                    variant="outline"
                    className="mr-3 shrink-0"
                    onClick={() => onOpenCard(card)}
                  >
                    <ClipboardCheckIcon />
                    {gt("Review and close")}
                  </Button>
                ) : null}
              </div>
            );
          })}
          <div className="flex flex-wrap gap-x-3 gap-y-1 px-3 py-2 text-2xs text-muted-foreground">
            <LegendSwatch className="bg-success">{gt("Done", { $context: "legend" })}</LegendSwatch>
            <LegendSwatch className="bg-info">
              {gt("In progress", { $context: "legend" })}
            </LegendSwatch>
            <LegendSwatch className="bg-info/40">
              {gt("Ready", { $context: "legend" })}
            </LegendSwatch>
            <LegendSwatch className={WAITING_SWATCH}>
              {gt("Waiting", { $context: "legend, tasks waiting on others" })}
            </LegendSwatch>
          </div>
        </div>
      )}
    </Section>
  );

  const dueList = (
    <Section
      ref={dueRef}
      title={gt("Due dates")}
      hint={
        <button
          type="button"
          onClick={onShowBoard}
          className="cursor-pointer text-primary outline-none hover:underline focus-visible:underline"
        >
          {gt("Open the board")}
        </button>
      }
    >
      {due.length === 0 ? (
        <p className="px-0.5 text-xs text-muted-foreground">{gt("Nothing due this week.")}</p>
      ) : (
        <div className="flex flex-col rounded-xl border border-border bg-card py-1">
          {due.map((card) => {
            const days = daysUntil(card.dueDate ?? today, today);
            return (
              <button
                key={card.key}
                type="button"
                onClick={() => onOpenCard(card)}
                className="flex min-w-0 cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <ProjectDot
                  name={projectOf(card)?.title ?? null}
                  className={cn("size-2", days < 0 && "bg-destructive text-destructive")}
                />
                <span className="min-w-0 flex-1 truncate">
                  {card.title}
                  {partOf(card)}
                </span>
                <DueChip dueDate={card.dueDate ?? today} today={today} />
              </button>
            );
          })}
        </div>
      )}
    </Section>
  );

  const unlockList = (
    <Section title={gt("Do this first: unlocks the most")}>
      {leaders.length === 0 ? (
        <p className="px-0.5 text-xs text-muted-foreground">
          {gt("No task is waiting on another one.")}
        </p>
      ) : (
        <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card">
          {leaders.map(({ card, unlocks }) => {
            const open = openUnlock === card.key;
            return (
              <div key={card.key} className="flex min-w-0 flex-col">
                <div className="flex min-w-0 items-center gap-1 pr-2">
                  <button
                    type="button"
                    onClick={() => onOpenCard(card)}
                    className="min-w-0 flex-1 cursor-pointer truncate px-3 py-2 text-left text-sm outline-none hover:underline focus-visible:underline"
                  >
                    <span className="font-medium">{card.title}</span>
                    <span className="text-muted-foreground">
                      {" · "}
                      {gt("unlocks {count}", { count: unlocks.length })}
                    </span>
                  </button>
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-expanded={open}
                    aria-label={gt("Show the {count} tasks it unlocks", { count: unlocks.length })}
                    onClick={() => setOpenUnlock(open ? null : card.key)}
                  >
                    <span className="tabular-nums">{unlocks.length}</span>
                    <ChevronRightIcon className={cn("transition-transform", open && "rotate-90")} />
                  </Button>
                </div>
                {open ? (
                  <ul className="flex flex-col gap-0.5 pr-3 pb-2 pl-6">
                    {unlocks.map((task) => (
                      <li key={task.key} className="min-w-0">
                        <button
                          type="button"
                          onClick={() => onOpenCard(task)}
                          className="block max-w-full cursor-pointer truncate text-left text-xs text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:underline"
                        >
                          {task.title}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );

  const addedList =
    added.length === 0 ? null : (
      <Section title={gt("Tasks the AI added")} count={added.length}>
        <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card">
          {added.map(({ card, foundIn, undoable }) => (
            <div key={card.key} className="flex min-w-0 items-center gap-1 pr-2 hover:bg-accent/50">
              <button
                type="button"
                onClick={() => onOpenCard(card)}
                className="min-w-0 flex-1 cursor-pointer px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <span className="block truncate text-sm font-medium">{card.title}</span>
                {foundIn !== null ? (
                  <span className="block truncate text-xs text-muted-foreground">
                    {gt("Found while doing “{title}”", { title: foundIn.title })}
                  </span>
                ) : null}
              </button>
              {/* An agent's addition can be taken back until someone starts it. */}
              {undoable ? (
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt("Take back “{title}”", { title: card.title })}
                  onClick={() =>
                    void mutateBoard(
                      card.environmentId,
                      { type: "card.undoAdd", cardId: card.id },
                      gt("Could not take the task back"),
                    )
                  }
                >
                  <Undo2Icon />
                  {gt("Undo")}
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      </Section>
    );

  const dayOf = (iso: string) => dayKey(new Date(iso));
  const weekDays = pastDays(now, 7);
  const delivered = keyed.filter((card) => !requirementKeys.has(card.key));
  const week = lastSevenDays(delivered, dayOf, weekDays);
  const weekAgent = week.reduce((sum, day) => sum + day.agent, 0);
  const weekUser = week.reduce((sum, day) => sum + day.user, 0);
  const change = finishedDelta(delivered, dayOf, weekDays, pastDays(now, 7, 7));
  const tallest = Math.max(1, ...week.map((day) => day.agent + day.user));
  const weekdayFormat = new Intl.DateTimeFormat(locale, { weekday: "narrow" });
  const shortDate = (date: Date) =>
    date.toLocaleDateString(locale, { month: "numeric", day: "numeric" });
  const finished = delivered
    .filter(
      (card) =>
        card.column === "done" &&
        card.completedAt !== null &&
        weekDays.includes(dayOf(card.completedAt)),
    )
    .toSorted((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? ""));
  // One request per delivered card, so they are read only while the look back shows.
  const summariesByKey = useAtomValue(
    deliverySummariesAtom(
      JSON.stringify(view === "week" ? finished.map((card) => [card.environmentId, card.id]) : []),
    ),
  );
  const deliveries = finished.map((card) => ({
    card,
    by: finishedBy(card),
    summary: summaryOfCompletion(card, summariesByKey.get(card.key) ?? null),
  }));
  const followUps = followUpsOf(deliveries);
  const filtered = selectedDay !== null || who !== null;
  const shown = deliveries.filter(
    (entry) =>
      (selectedDay === null || dayOf(entry.card.completedAt ?? "") === selectedDay) &&
      (who === null || entry.by === who),
  );
  const shownDays = [...new Set(shown.map((entry) => dayOf(entry.card.completedAt ?? "")))];
  const dayLabel = (day: string) =>
    day === today
      ? gt("Today", { $context: "chart day label" })
      : (parseDayKey(day) ?? now).toLocaleDateString(locale, {
          weekday: "long",
          month: "numeric",
          day: "numeric",
        });

  const weekChart = (
    <Section
      title={gt("Finished each day")}
      className="@2xl:col-span-7"
      hint={
        <span className="flex items-center gap-3">
          <LegendSwatch className="bg-info">
            {gt("Agents {count}", { count: weekAgent })}
          </LegendSwatch>
          <LegendSwatch className="bg-warning">
            {gt("You {count}", { count: weekUser })}
          </LegendSwatch>
        </span>
      }
    >
      <div
        role="group"
        aria-label={gt("Cards finished each of the last 7 days, by agents and by you")}
        className="grid grid-cols-7 gap-1.5 rounded-xl border border-border bg-card p-3"
      >
        {week.map((day) => {
          const date = new Date(`${day.day}T12:00:00`);
          const isToday = day.day === today;
          const selected = selectedDay === day.day;
          const label = gt("{day}: agents {agent}, you {user}", {
            day: day.day,
            agent: day.agent,
            user: day.user,
          });
          return (
            <Tooltip key={day.day}>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={label}
                    aria-pressed={selected}
                    onClick={() => setSelectedDay(selected ? null : day.day)}
                    className={cn(
                      "flex min-w-0 cursor-pointer flex-col items-center gap-1 rounded-md py-1 outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                      selected && "bg-accent",
                    )}
                  />
                }
              >
                <span className="flex h-16 w-full flex-col items-center justify-end gap-0.5 px-0.5">
                  {day.user > 0 ? (
                    <span
                      className="w-full max-w-6 rounded-t-xs bg-warning"
                      style={{ height: `${(day.user / tallest) * 100}%` }}
                    />
                  ) : null}
                  {day.agent > 0 ? (
                    <span
                      className={cn("w-full max-w-6 bg-info", day.user === 0 && "rounded-t-xs")}
                      style={{ height: `${(day.agent / tallest) * 100}%` }}
                    />
                  ) : null}
                </span>
                <span
                  className={cn(
                    "text-2xs text-muted-foreground",
                    isToday && "font-semibold text-foreground",
                  )}
                >
                  {isToday
                    ? gt("Today", { $context: "chart day label" })
                    : weekdayFormat.format(date)}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="top">{label}</TooltipPopup>
            </Tooltip>
          );
        })}
      </div>
    </Section>
  );

  const followUpList = (
    <Section
      ref={followUpsRef}
      title={gt("Follow-ups left at delivery")}
      count={followUps.length}
      className="@2xl:col-span-5"
    >
      {followUps.length === 0 ? (
        <p className="px-0.5 text-xs text-muted-foreground">
          {gt("No delivery left anything open.")}
        </p>
      ) : (
        <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card">
          {followUps.map(({ card, openItems }) => (
            <button
              key={card.key}
              type="button"
              onClick={() => onOpenCard(card)}
              className="flex min-w-0 cursor-pointer flex-col gap-0.5 px-3 py-2 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <span className="truncate text-sm font-medium">{card.title}</span>
              <span className="line-clamp-2 text-xs break-words text-muted-foreground">
                {openItems.replace(/\s+/g, " ")}
              </span>
            </button>
          ))}
        </div>
      )}
    </Section>
  );

  const deliveryList = (
    <Section
      title={gt("Deliveries")}
      count={shown.length}
      className="@2xl:col-span-12"
      hint={
        filtered ? (
          <button
            type="button"
            onClick={() => {
              setSelectedDay(null);
              setWho(null);
            }}
            className="cursor-pointer text-primary outline-none hover:underline focus-visible:underline"
          >
            {gt("Show the last 7 days")}
          </button>
        ) : undefined
      }
    >
      {shown.length === 0 ? (
        <p className="px-0.5 text-xs text-muted-foreground">
          {selectedDay === today
            ? gt("Nothing finished today yet.")
            : filtered
              ? gt("Nothing finished matches this filter.")
              : gt("Nothing finished this week yet.")}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {shownDays.map((day) => (
            <div key={day} className="flex min-w-0 flex-col gap-1">
              <h4 className="px-0.5 text-2xs font-medium text-muted-foreground">{dayLabel(day)}</h4>
              <ul className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card">
                {shown
                  .filter((entry) => dayOf(entry.card.completedAt ?? "") === day)
                  .map(({ card, by, summary }) => {
                    const parent = parentOf(card);
                    const facts = summary?.facts ?? null;
                    return (
                      <li key={card.key} className="flex min-w-0 items-start gap-2.5 px-3 py-2">
                        <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-success/15 text-success">
                          <CheckIcon className="size-3" strokeWidth={3} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <button
                            type="button"
                            onClick={() => onOpenCard(card)}
                            className="block w-full min-w-0 cursor-pointer text-left outline-none hover:underline focus-visible:underline"
                          >
                            <span className="block truncate text-sm font-medium">
                              {card.title}
                              {parent !== null ? (
                                <span className="font-normal text-muted-foreground">
                                  {" "}
                                  · {parent.title}
                                </span>
                              ) : null}
                            </span>
                            {(() => {
                              // Until summaries load, the card's own line; then only this
                              // completion's, never one left from an earlier time.
                              const headline =
                                summary?.headline ??
                                (summariesByKey.get(card.key) == null
                                  ? card.summaryHeadline
                                  : null);
                              return headline === null ? null : (
                                <span className="block truncate text-xs text-muted-foreground">
                                  “{headline}”
                                </span>
                              );
                            })()}
                          </button>
                          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5">
                            <span
                              className={cn(
                                "inline-flex shrink-0 items-center gap-1 rounded px-1 text-2xs",
                                by === "agent"
                                  ? "bg-info/14 text-info-foreground"
                                  : "bg-warning/16 text-warning-foreground",
                              )}
                            >
                              {by === "agent" ? (
                                <BotIcon aria-hidden className="size-3" />
                              ) : (
                                <UserRoundIcon aria-hidden className="size-3" />
                              )}
                              {by === "agent"
                                ? gt("AI", { $context: "a task an agent does" })
                                : gt("You", { $context: "a task the user does themselves" })}
                            </span>
                            {facts?.branch != null ? (
                              <span className="max-w-full truncate rounded bg-secondary px-1 font-mono text-2xs text-muted-foreground">
                                {facts.branch}
                              </span>
                            ) : null}
                            {facts?.pullRequests.map((pr) => (
                              <a
                                key={pr.url}
                                href={pr.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex shrink-0 items-center gap-0.5 rounded px-0.5 text-2xs text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                              >
                                <PullRequestGlyph.pullRequest aria-hidden className="size-3" />
                                {gt("PR #{number}", { number: pr.number })}
                              </a>
                            ))}
                          </div>
                        </div>
                      </li>
                    );
                  })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </Section>
  );

  const weekFrom = new Date(now);
  weekFrom.setDate(weekFrom.getDate() - 6);
  const reportFrom = parseDayKey(weekStartOf(today)) ?? now;

  return (
    <div className="@container flex min-h-0 flex-1 flex-col overflow-y-auto scrollbar-gutter-both">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 pb-6">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {view === "week" ? (
            <h2 className="min-w-0 text-xl font-semibold tracking-tight">
              {gt("Last 7 days · {range}", {
                range: new Intl.DateTimeFormat(locale, {
                  month: "numeric",
                  day: "numeric",
                }).formatRange(weekFrom, now),
              })}
            </h2>
          ) : (
            <h2 className="flex items-baseline gap-2 text-2xl font-semibold tracking-tight">
              {now.toLocaleDateString(locale, { month: "long", day: "numeric" })}
              <span className="text-sm font-normal text-muted-foreground">
                {now.toLocaleDateString(locale, { weekday: "long" })}
              </span>
            </h2>
          )}
          <span className="flex-1" />
          {view === "week" ? (
            <Button
              size="xs"
              variant="outline"
              className="max-w-full"
              onClick={() => {
                const report = boardWeeklyReport({
                  cards: live,
                  weekStart: weekStartOf(today),
                  dayOf,
                  groupOf: (card) =>
                    modules.find(
                      (module) =>
                        module.environmentId === (card as KeyedCard).environmentId &&
                        module.id === card.moduleId,
                    )?.name ??
                    projectOf(card as KeyedCard)?.title ??
                    null,
                });
                void writeTextToClipboard(report).then(
                  () => setCopied(true),
                  () => setCopied(false),
                );
              }}
            >
              {copied ? <CheckIcon /> : <CopyIcon />}
              <span className="truncate">
                {copied
                  ? gt("Copied")
                  : gt("Copy the week's report (from {date})", { date: shortDate(reportFrom) })}
              </span>
            </Button>
          ) : null}
          <div className="flex rounded-lg bg-secondary p-0.5" role="tablist">
            {(["today", "week"] as const).map((entry) => (
              <button
                key={entry}
                type="button"
                role="tab"
                aria-selected={view === entry}
                onClick={() => {
                  setView(entry);
                  setSelectedDay(null);
                  setWho(null);
                }}
                className={cn(
                  "cursor-pointer rounded-md px-3 py-0.5 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  view === entry && "bg-background font-medium text-foreground shadow-xs",
                )}
              >
                {entry === "today"
                  ? gt("Today", { $context: "switch to today's work" })
                  : gt("Review", { $context: "switch to looking back at recent work" })}
              </button>
            ))}
          </div>
        </div>
        {view === "today" ? (
          <>
            {/* Where the day stands in four numbers; each leads to the card that explains it. */}
            <div className="grid grid-cols-2 gap-2 @2xl:grid-cols-4">
              <StatTile
                icon={<ClipboardCheckIcon />}
                tint="bg-warning/16 text-warning-foreground"
                count={leftCount}
                label={gt("To do today")}
                onClick={() => reveal(todayRef.current)}
              />
              <StatTile
                icon={<BotIcon />}
                tint="bg-info/14 text-info-foreground"
                count={running.length}
                label={gt("AI at work")}
                onClick={() => reveal(runningRef.current)}
              />
              <StatTile
                icon={<CalendarClockIcon />}
                tint={
                  overdue > 0
                    ? "bg-destructive/12 text-destructive-foreground"
                    : "bg-secondary text-muted-foreground"
                }
                countClassName={overdue > 0 ? "text-destructive-foreground" : undefined}
                count={overdue}
                label={gt("Overdue")}
                onClick={() => reveal(dueRef.current)}
              />
              <StatTile
                icon={<CheckIcon />}
                tint="bg-success/15 text-success"
                count={doneToday}
                label={gt("Done today", { $context: "count of cards finished today" })}
                aside={<MiniBars week={week} today={today} />}
                onClick={() => {
                  setSelectedDay(today);
                  setWho(null);
                  setView("week");
                }}
              />
            </div>
            <div className="grid grid-cols-1 gap-5 @2xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @2xl:items-start">
              {todayList}
              {runningList}
              {requirementList}
              {dueList}
              {unlockList}
              {addedList}
            </div>
          </>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2 @2xl:grid-cols-4">
              <StatTile
                icon={<CheckIcon />}
                tint="bg-success/15 text-success"
                count={weekAgent + weekUser}
                label={gt("All finished")}
                detail={
                  <span className="min-w-0 truncate rounded-full bg-secondary px-1.5 text-2xs text-muted-foreground tabular-nums">
                    {change.delta === 0
                      ? gt("Same as the 7 days before")
                      : gt("{delta} vs the 7 days before", {
                          delta: change.delta > 0 ? `+${change.delta}` : `${change.delta}`,
                        })}
                  </span>
                }
                pressed={who === null}
                onClick={() => setWho(null)}
              />
              <StatTile
                icon={<BotIcon />}
                tint="bg-info/14 text-info-foreground"
                count={weekAgent}
                label={gt("Finished by AI")}
                pressed={who === "agent"}
                onClick={() => setWho(who === "agent" ? null : "agent")}
              />
              <StatTile
                icon={<UserRoundIcon />}
                tint="bg-warning/16 text-warning-foreground"
                count={weekUser}
                label={gt("Finished by you")}
                pressed={who === "user"}
                onClick={() => setWho(who === "user" ? null : "user")}
              />
              <StatTile
                icon={<ListTodoIcon />}
                tint="bg-secondary text-muted-foreground"
                count={followUps.length}
                label={gt("Left follow-ups")}
                onClick={() => reveal(followUpsRef.current)}
              />
            </div>
            <div className="grid grid-cols-1 gap-5 @2xl:grid-cols-12 @2xl:items-start">
              {weekChart}
              {followUpList}
              {deliveryList}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function StatTile({
  icon,
  tint,
  count,
  countClassName,
  label,
  detail,
  aside,
  pressed,
  onClick,
}: {
  readonly icon: ReactNode;
  readonly tint: string;
  readonly count: number;
  readonly countClassName?: string | undefined;
  readonly label: string;
  /** A note beside the number, such as how it compares with before. */
  readonly detail?: ReactNode;
  /** A small chart at the tile's end. */
  readonly aside?: ReactNode;
  /** For a tile that filters a list: whether its filter is on. */
  readonly pressed?: boolean;
  readonly onClick?: () => void;
}) {
  const body = (
    <>
      <span
        className={cn("grid size-7 shrink-0 place-items-center rounded-lg [&_svg]:size-4", tint)}
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={cn("text-lg leading-tight font-semibold tabular-nums", countClassName)}>
            {count}
          </span>
          {detail}
        </span>
        <span className="block truncate text-2xs text-muted-foreground">{label}</span>
      </span>
      {aside}
    </>
  );
  const className =
    "flex min-w-0 items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2 text-left";
  return onClick === undefined ? (
    <div className={className}>{body}</div>
  ) : (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={pressed}
      className={cn(
        className,
        "cursor-pointer outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        pressed && "border-primary/40 bg-primary/6",
      )}
    >
      {body}
    </button>
  );
}

/** The last seven days' finished counts as tiny bars, today last and strongest. */
function MiniBars({
  week,
  today,
}: {
  readonly week: ReadonlyArray<{
    readonly day: string;
    readonly agent: number;
    readonly user: number;
  }>;
  readonly today: string;
}) {
  const tallest = Math.max(1, ...week.map((day) => day.agent + day.user));
  return (
    <span aria-hidden className="hidden h-6 shrink-0 items-end gap-0.5 @sm:flex">
      {week.map((day) => {
        const count = day.agent + day.user;
        return (
          <span
            key={day.day}
            className={cn(
              "w-1 rounded-t-xs",
              count === 0 ? "h-px bg-border" : day.day === today ? "bg-success" : "bg-success/45",
            )}
            style={
              count === 0 ? undefined : { height: `${Math.max(15, (count / tallest) * 100)}%` }
            }
          />
        );
      })}
    </span>
  );
}

function LegendSwatch({
  className,
  children,
}: {
  readonly className: string;
  readonly children: ReactNode;
}) {
  return (
    <span className="flex items-center gap-1.5">
      <span aria-hidden className={cn("size-2 shrink-0 rounded-xs", className)} />
      {children}
    </span>
  );
}
