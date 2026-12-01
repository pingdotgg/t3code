import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT, useLocale, useMessages } from "gt-react";
import { boardWeeklyReport } from "@t3tools/contracts";
import {
  BotIcon,
  CheckIcon,
  ClipboardCheckIcon,
  CopyIcon,
  ListOrderedIcon,
  MessageSquareIcon,
  PlayIcon,
  RefreshCwIcon,
  ReplyIcon,
  StepForwardIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { displayThreadTitle } from "../../lib/threadTitle";
import { cn } from "../../lib/utils";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import type { EnvironmentBoardCard, EnvironmentBoardModule } from "../../state/board";
import { useThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { dayKey, daysUntil } from "./board.logic";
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
  children,
}: {
  readonly title: string;
  readonly count?: number | undefined;
  readonly hint?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 items-center gap-2 px-0.5 text-xs">
        <h3 className="font-medium text-foreground">{title}</h3>
        {count !== undefined ? (
          <span className="rounded-full bg-secondary px-1.5 text-2xs text-muted-foreground tabular-nums">
            {count}
          </span>
        ) : null}
        <span className="flex-1" />
        {hint !== undefined ? (
          <span className="truncate text-2xs text-muted-foreground">{hint}</span>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/**
 * The board's first page: what to do today. The list on the left is the day's work in order, each
 * with its own button, ticked off as it gets done; agents at work sit under it. Requirements and
 * due dates are on the right. Looking back (the week's count and what got finished) is one switch
 * away.
 */
export function BoardTodayView({
  briefEnabled,
  modules,
  cards,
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
  const startCardThread = useStartCardThread();
  const today = dayKey(now);
  // Opened from the "done today" count, the look back lists today's only.
  const [onlyToday, setOnlyToday] = useState(false);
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
    <Section
      title={gt("Today", { $context: "heading of the list of today's work" })}
      count={leftCount}
      hint={briefLine}
    >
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
      title={gt("Running")}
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
    <Section title={gt("Requirements")} hint={gt("tasks done / all")}>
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
            return (
              <button
                key={card.key}
                type="button"
                onClick={() => onOpenCard(card)}
                className="flex min-w-0 cursor-pointer flex-col gap-1.5 px-3 py-2.5 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <span className="flex min-w-0 items-center gap-1.5 text-sm">
                  <ProjectDot name={projectOf(card)?.title ?? null} className="size-2" />
                  <span className="min-w-0 flex-1 truncate font-medium">{card.title}</span>
                  {card.dueDate !== null ? <DueChip dueDate={card.dueDate} today={today} /> : null}
                </span>
                <span className="flex items-center gap-2">
                  <ProgressBar progress={progress} />
                  <span className="text-2xs text-muted-foreground tabular-nums">
                    {progress.done}/{progress.total}
                  </span>
                </span>
              </button>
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
      title={gt("Due soon")}
      hint={
        <button
          type="button"
          onClick={onShowBoard}
          className="cursor-pointer text-primary outline-none hover:underline focus-visible:underline"
        >
          {gt("Calendar")}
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
                <span className="min-w-0 flex-1 truncate">{card.title}</span>
                <DueChip dueDate={card.dueDate ?? today} today={today} />
              </button>
            );
          })}
        </div>
      )}
    </Section>
  );

  const weekDays = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(now);
    date.setDate(date.getDate() - (6 - index));
    return dayKey(date);
  });
  const week = lastSevenDays(
    keyed.filter((card) => !requirementKeys.has(card.key)),
    (iso) => dayKey(new Date(iso)),
    weekDays,
  );
  const weekAgent = week.reduce((sum, day) => sum + day.agent, 0);
  const weekUser = week.reduce((sum, day) => sum + day.user, 0);
  const tallest = Math.max(1, ...week.map((day) => day.agent + day.user));
  const weekdayFormat = new Intl.DateTimeFormat(locale, { weekday: "narrow" });
  const finished = keyed
    .filter(
      (card) =>
        !requirementKeys.has(card.key) &&
        card.column === "done" &&
        card.completedAt !== null &&
        (onlyToday ? [today] : weekDays).includes(dayKey(new Date(card.completedAt))),
    )
    .toSorted((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? ""));

  const weekChart = (
    <Section title={gt("Finished in the last 7 days")}>
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3">
        <div className="flex items-end gap-3">
          <span className="text-3xl leading-none font-semibold tabular-nums">
            {weekAgent + weekUser}
          </span>
          <span className="pb-0.5 text-xs text-muted-foreground">{gt("cards and tasks")}</span>
          <span className="flex-1" />
          <span className="flex flex-col items-end gap-0.5 text-xs text-muted-foreground">
            <LegendSwatch className="bg-info">
              {gt("Agents {count}", { count: weekAgent })}
            </LegendSwatch>
            <LegendSwatch className="bg-warning">
              {gt("You {count}", { count: weekUser })}
            </LegendSwatch>
          </span>
        </div>
        <div
          role="img"
          aria-label={gt("Cards finished each of the last 7 days, by agents and by you")}
          className="grid grid-cols-7 gap-1.5"
        >
          {week.map((day) => {
            const date = new Date(`${day.day}T12:00:00`);
            const isToday = day.day === today;
            const label = gt("{day}: agents {agent}, you {user}", {
              day: day.day,
              agent: day.agent,
              user: day.user,
            });
            return (
              <Tooltip key={day.day}>
                <TooltipTrigger
                  render={
                    <div
                      tabIndex={0}
                      aria-label={label}
                      className="flex flex-col items-center gap-1 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    />
                  }
                >
                  <div className="flex h-16 w-full flex-col items-center justify-end gap-0.5">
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
                  </div>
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
      </div>
    </Section>
  );

  const finishedList = (
    <Section
      title={
        onlyToday ? gt("Done today", { $context: "count of cards finished today" }) : gt("Finished")
      }
      count={finished.length}
      hint={
        onlyToday ? (
          <button
            type="button"
            onClick={() => setOnlyToday(false)}
            className="cursor-pointer text-primary outline-none hover:underline focus-visible:underline"
          >
            {gt("Show the last 7 days")}
          </button>
        ) : undefined
      }
    >
      {finished.length === 0 ? (
        <p className="px-0.5 text-xs text-muted-foreground">
          {onlyToday ? gt("Nothing finished today yet.") : gt("Nothing finished this week yet.")}
        </p>
      ) : (
        <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card">
          {finished.map((card) => {
            const parent = parentOf(card);
            return (
              <button
                key={card.key}
                type="button"
                onClick={() => onOpenCard(card)}
                className="flex min-w-0 cursor-pointer items-start gap-2.5 px-3 py-2 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-success/15 text-success">
                  <CheckIcon className="size-3" strokeWidth={3} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">
                    {card.title}
                    {parent !== null ? (
                      <span className="font-normal text-muted-foreground"> · {parent.title}</span>
                    ) : null}
                  </span>
                  {card.summaryHeadline !== null ? (
                    <span className="block truncate text-xs text-muted-foreground">
                      “{card.summaryHeadline}”
                    </span>
                  ) : null}
                </span>
                <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                  {new Date(card.completedAt ?? "").toLocaleDateString(locale, {
                    month: "numeric",
                    day: "numeric",
                  })}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </Section>
  );

  return (
    <div className="@container flex min-h-0 flex-1 flex-col overflow-y-auto scrollbar-gutter-both">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 pb-6">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h2 className="flex items-baseline gap-2 text-2xl font-semibold tracking-tight">
            {now.toLocaleDateString(locale, { month: "long", day: "numeric" })}
            <span className="text-sm font-normal text-muted-foreground">
              {now.toLocaleDateString(locale, { weekday: "long" })}
            </span>
          </h2>
          <span className="flex-1" />
          {view === "week" ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                const report = boardWeeklyReport({
                  cards: live,
                  weekStart: weekStartOf(today),
                  dayOf: (iso) => dayKey(new Date(iso)),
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
              {copied ? gt("Copied") : gt("Copy this week's report")}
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
                  setOnlyToday(false);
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
          // Where the day stands, in three numbers: what waits on the user, what agents are on,
          // and what got done.
          <div className="grid grid-cols-3 gap-2">
            <StatTile
              icon={<ClipboardCheckIcon />}
              tint="bg-warning/16 text-warning-foreground"
              count={leftCount}
              label={gt("To do today")}
            />
            <StatTile
              icon={<BotIcon />}
              tint="bg-info/14 text-info-foreground"
              count={running.length}
              label={gt("AI at work")}
            />
            <StatTile
              icon={<CheckIcon />}
              tint="bg-success/15 text-success"
              count={doneToday}
              label={gt("Done today", { $context: "count of cards finished today" })}
              onClick={() => {
                setOnlyToday(true);
                setView("week");
              }}
            />
          </div>
        ) : null}
        {view === "today" ? (
          <div className="grid gap-5 @3xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @3xl:items-start">
            <div className="flex min-w-0 flex-col gap-5">
              {todayList}
              {runningList}
            </div>
            <div className="flex min-w-0 flex-col gap-5">
              {requirementList}
              {dueList}
            </div>
          </div>
        ) : (
          <div className="grid gap-5 @3xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @3xl:items-start">
            {finishedList}
            {weekChart}
          </div>
        )}
      </div>
    </div>
  );
}

function StatTile({
  icon,
  tint,
  count,
  label,
  onClick,
}: {
  readonly icon: ReactNode;
  readonly tint: string;
  readonly count: number;
  readonly label: string;
  readonly onClick?: () => void;
}) {
  const body = (
    <>
      <span
        className={cn("grid size-7 shrink-0 place-items-center rounded-lg [&_svg]:size-4", tint)}
      >
        {icon}
      </span>
      <span className="min-w-0">
        <span className="block text-lg leading-tight font-semibold tabular-nums">{count}</span>
        <span className="block truncate text-2xs text-muted-foreground">{label}</span>
      </span>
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
      className={cn(
        className,
        "cursor-pointer outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
      )}
    >
      {body}
    </button>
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
