/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { GoalCheck, GoalEvent } from "@t3tools/client-runtime/moorage-sample-work";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CircleCheckIcon,
  CircleXIcon,
  ClipboardCheckIcon,
  EllipsisIcon,
  MessageSquareIcon,
  PencilLineIcon,
  PlusIcon,
  RulerIcon,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { PullRequestSection } from "~/components/pullRequest/PullRequestSummaryTab";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { cn } from "~/lib/utils";
import { pretend } from "../panel/pretend";
import { useProductsState } from "../products/store";
import { Happening, Timeline } from "../panel/Timeline";
import { itemKey, timeAgo } from "../panel/workItem";
import type { Goal, WorkScope } from "../products/data";
import type { WorkRowView } from "../products/model";
import { KIND_ICON } from "../shared/look";
import { WorkItemRow } from "../shared/WorkItemRow";
import {
  amount,
  builderOf,
  changeAfter,
  dateOf,
  elsewhere,
  GOAL_STATUS,
  goalAddress,
  goalNeeds,
  hasChart,
  headlineOf,
  measuredWhen,
  sinceLastMonth,
  targetOf,
  workTowards,
  type GoalAction,
  type GoalView as GoalEntry,
} from "./goal";
import { GoalChart, Mark } from "./GoalChart";
import { GoalStatusIcon } from "./GoalStatus";

const ACTIONS: Record<GoalAction, { readonly label: string; readonly icon: LucideIcon }> = {
  "new-story": { label: "New Story", icon: PlusIcon },
  "set-measure": { label: "Set a measure", icon: RulerIcon },
  check: { label: "Check now", icon: ClipboardCheckIcon },
};

const EVENTS: Record<GoalEvent["kind"], { readonly icon: LucideIcon; readonly title: string }> = {
  set: { icon: KIND_ICON.goal, title: "Set" },
  target: { icon: PencilLineIcon, title: "Changed the target" },
  note: { icon: MessageSquareIcon, title: "Note" },
  retired: { icon: ArchiveIcon, title: "Retired" },
  "brought-back": { icon: ArchiveRestoreIcon, title: "Brought back" },
};

function ActionButton({
  action,
  goal,
  quiet = false,
}: {
  readonly action: GoalAction;
  readonly goal: Goal;
  /** Where the Goal doesn't wait for it. */
  readonly quiet?: boolean;
}) {
  const { label, icon: Icon } = ACTIONS[action];
  return (
    <Button
      size="xs"
      variant={quiet ? "outline" : "default"}
      onClick={() => pretend(`${label}: ${goal.name}`)}
    >
      <Icon />
      {label}
    </Button>
  );
}

function Strip({
  needsYou = false,
  button,
  children,
}: {
  readonly needsYou?: boolean;
  readonly button: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section
      aria-label="What happens next"
      className={cn(
        "mt-3 flex min-h-11.5 flex-wrap items-center justify-between gap-x-4 gap-y-2.5 rounded-lg border px-4 py-2.5",
        needsYou ? "border-transparent bg-decision/8 dark:bg-decision/16" : "bg-muted/40",
      )}
    >
      <p className="min-w-0 flex-auto text-sm [overflow-wrap:anywhere]">{children}</p>
      {button}
    </section>
  );
}

function Fact({ name, children }: { readonly name: string; readonly children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{name}</dt>
      <dd className="text-lg leading-snug tabular-nums">{children}</dd>
    </div>
  );
}

/** How it is going, the numbers behind it and which way it went: what the page is for. */
function HowItIsGoing({ goal, checkDue }: { readonly goal: Goal; readonly checkDue: boolean }) {
  const { measure } = goal;
  const { status, trend } = headlineOf(goal);
  const since = measure.kind === "number" ? sinceLastMonth(measure) : null;
  const check = measure.kind === "by-hand" ? measure.checks[0]! : null;
  return (
    <section aria-label="How it is going" className="mt-4 rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="flex min-w-0 items-start gap-2 text-lg leading-snug">
          <GoalStatusIcon goal={goal} className="mt-0.5 size-5" />
          <span className="min-w-0">
            <strong className="font-semibold">{GOAL_STATUS[status]}</strong>
            {trend}
          </span>
        </p>
        {check && !checkDue ? <ActionButton action="check" goal={goal} quiet /> : null}
      </div>
      {measure.kind === "number" ? (
        <dl className="mt-3 flex flex-wrap gap-x-10 gap-y-3">
          <Fact name="Now">
            {amount(measure, measure.readings[measure.readings.length - 1]!.value)}
          </Fact>
          <Fact name="Target">{targetOf(measure)}</Fact>
          {since ? (
            <Fact name={since.when === "a month ago" ? "A month ago" : since.when}>
              {amount(measure, since.value)}
            </Fact>
          ) : null}
        </dl>
      ) : check ? (
        <>
          <dl className="mt-3 flex flex-wrap gap-x-10 gap-y-3">
            <Fact name={`Last checked by ${check.by}`}>{dateOf(check.hoursAgo)}</Fact>
            <Fact name="Found">{check.good ? "Good" : "Not good"}</Fact>
          </dl>
          {check.words ? <p className="mt-3 text-sm leading-relaxed">{check.words}</p> : null}
        </>
      ) : null}
    </section>
  );
}

function Activity({
  events,
  checks,
}: {
  readonly events: ReadonlyArray<GoalEvent>;
  readonly checks: ReadonlyArray<GoalCheck>;
}) {
  const happened = [
    ...events.map((event) => ({ ...EVENTS[event.kind], ...event })),
    ...checks.map((check) => ({
      ...check,
      kind: "check" as const,
      icon: check.good ? CircleCheckIcon : CircleXIcon,
      title: `Checked: ${check.good ? "good" : "not good"}`,
      thread: undefined,
      target: undefined,
    })),
  ].toSorted((left, right) => left.hoursAgo - right.hoursAgo);
  return (
    <Timeline>
      {happened.map(({ kind, icon, title, by, hoursAgo, thread, target, words }) => (
        <Happening
          key={`${kind}:${hoursAgo}`}
          icon={icon}
          title={title}
          facts={[by, timeAgo(hoursAgo), ...(thread ? [`in “${thread}”`] : [])]}
          change={target && { ...target, why: words }}
          words={kind === "retired" ? words && `“${words}”` : words}
        />
      ))}
    </Timeline>
  );
}

/** One Goal, from how it is going to the work that points to it. It is never started or Done. */
export function GoalView({
  entry,
  scope,
  selected,
  onOpen,
}: {
  readonly entry: GoalEntry;
  readonly scope: WorkScope;
  /** The open item beside it, as `project:number`. */
  readonly selected: string | null;
  readonly onOpen: (row: WorkRowView) => void;
}) {
  const { goal, product } = entry;
  const { exampleWork } = useProductsState().home;
  const { measure } = goal;
  const projects = scope.project ? [scope.project] : product.projects;
  const { open, finished } = workTowards(goal, projects);
  const key = goalAddress(entry);
  const needs = goalNeeds(entry, open, scope);
  const others = elsewhere(entry, scope);
  const retired = goal.retired ? goal.events.find((event) => event.kind === "retired") : undefined;
  const checks = measure.kind === "by-hand" ? measure.checks : [];
  const row = (item: WorkRowView, aside?: ReactNode) => (
    <WorkItemRow
      row={item}
      selected={selected === itemKey(item)}
      showProject={projects.length > 1}
      aside={aside}
      onOpen={onOpen}
    />
  );
  // What already stands at the top isn't told again.
  const earlier = {
    events: goal.events.filter((event) => event !== retired),
    checks: goal.retired ? checks : checks.slice(1),
  };
  return (
    <article
      aria-label={goal.name}
      className="h-full overflow-y-auto scrollbar-gutter-both bg-background"
    >
      <div className="mx-auto max-w-3xl pt-4 pb-6">
        <header className="px-4 pb-4">
          <div className="flex items-start gap-3">
            <h2 className="min-w-0 flex-1 text-xl leading-snug font-semibold [overflow-wrap:anywhere]">
              {goal.name}
            </h2>
            {goal.retired ? null : (
              <Menu>
                <MenuTrigger
                  render={<Button size="icon-xs" variant="ghost" />}
                  aria-label="More for this Goal"
                >
                  <EllipsisIcon />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuItem onClick={() => pretend(`Retired: ${goal.name}`)}>
                    <ArchiveIcon />
                    <MenuItemLabel>Retire</MenuItemLabel>
                  </MenuItem>
                </MenuPopup>
              </Menu>
            )}
          </div>
          <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{goal.why}</p>
          {goal.retired ? (
            <Strip
              button={
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => pretend(`Brought back: ${goal.name}`)}
                >
                  <ArchiveRestoreIcon />
                  Bring back
                </Button>
              }
            >
              {retired
                ? `Retired ${timeAgo(retired.hoursAgo)} by ${retired.by}${retired.words ? `: ${retired.words}` : ""}`
                : "Retired"}
            </Strip>
          ) : (
            <HowItIsGoing goal={goal} checkDue={needs?.action === "check"} />
          )}
          {needs ? (
            <Strip needsYou button={<ActionButton action={needs.action} goal={goal} />}>
              {needs.sentence}
            </Strip>
          ) : null}
        </header>
        {measure.kind === "number" ? (
          <div className="px-4 pt-2 pb-5">
            {hasChart(measure) ? (
              <GoalChart goal={goal} measure={measure} finished={finished} />
            ) : null}
            <p
              className={cn(
                "text-xs leading-relaxed text-muted-foreground",
                hasChart(measure) && "mt-3",
              )}
            >
              {hasChart(measure) ? "" : "The chart starts with the second measurement. "}
              {measuredWhen(measure)}.
              {hasChart(measure) && finished.some((work) => work.number !== null)
                ? " The numbers in the chart mark finished work."
                : ""}
            </p>
          </div>
        ) : null}
        {(goal.retired && open.length === 0) || needs?.action === "new-story" ? null : (
          <PullRequestSection
            title={
              open.length === 0 || open[0]!.state === "in_progress"
                ? "Working on it"
                : "Not started yet"
            }
            openKey={`moorage:goal:${key}:open`}
          >
            {open.length > 0 ? (
              <ul className="-mx-4 flex flex-col">
                {open.map((item) => {
                  const builder = builderOf(item);
                  return (
                    <li key={itemKey(item)}>{row(item, builder && `${builder} is building it`)}</li>
                  );
                })}
              </ul>
            ) : others.length > 0 ? (
              <p className="text-sm">
                No open work in {scope.project?.name}. {others.join(" ")}
              </p>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <p className="text-sm">Nobody is working on this</p>
                <ActionButton action="new-story" goal={goal} quiet />
              </div>
            )}
          </PullRequestSection>
        )}
        {finished.length > 0 ? (
          <PullRequestSection title="Finished work" openKey={`moorage:goal:${key}:finished`}>
            <ul className={cn("flex flex-col", hasChart(measure) ? "-mr-3" : "-mx-4")}>
              {finished.map(({ row: item, landed, number }) => (
                <li key={itemKey(item)} className="flex items-start">
                  {hasChart(measure) ? (
                    <span className="mt-2.5 w-4 shrink-0">
                      {number === null ? null : <Mark label={number} />}
                    </span>
                  ) : null}
                  <div className="min-w-0 flex-1">
                    {row(
                      item,
                      measure.kind === "number"
                        ? changeAfter(measure, landed)
                        : `Landed ${timeAgo(landed)}`,
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </PullRequestSection>
        ) : null}
        {earlier.events.length + earlier.checks.length > 0 ? (
          <PullRequestSection
            title="Activity"
            openKey={`moorage:goal:${key}:activity`}
            defaultOpen={false}
          >
            <Activity {...earlier} />
          </PullRequestSection>
        ) : null}
        {exampleWork ? (
          <p className="px-4 pt-3 text-xs text-muted-foreground">Example data</p>
        ) : null}
      </div>
    </article>
  );
}
