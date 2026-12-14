/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { GoalCheck, GoalEvent } from "@t3tools/client-runtime/moorage-sample-work";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CheckIcon,
  EllipsisIcon,
  GoalIcon,
  MessageSquareIcon,
  PlusIcon,
  RulerIcon,
  TargetIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";

import { PullRequestSection } from "~/components/pullRequest/PullRequestSummaryTab";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { pretend } from "../panel/pretend";
import { Happening, Timeline } from "../panel/Timeline";
import { itemKey, timeAgo } from "../panel/workItem";
import { ItemLink } from "../panel/WorkItemOverview";
import type { WorkScope } from "../products/data";
import type { WorkRowView } from "../products/model";
import {
  changeAfter,
  GOAL_STATUS,
  goalAddress,
  goalNextStep,
  measuredWhen,
  nowAndTarget,
  sinceLastMonth,
  statusOf,
  workTowards,
  type GoalAction,
  type GoalView as GoalEntry,
} from "./goal";
import { GoalChart } from "./GoalChart";
import { GoalStatusIcon } from "./GoalStatus";

const ACTIONS: Record<GoalAction, { readonly label: string; readonly icon: LucideIcon }> = {
  "new-story": { label: "New Story", icon: PlusIcon },
  "set-measure": { label: "Set a measure", icon: RulerIcon },
  check: { label: "Check now", icon: CheckIcon },
  "bring-back": { label: "Bring back", icon: ArchiveRestoreIcon },
};

const EVENTS: Record<GoalEvent["kind"], { readonly icon: LucideIcon; readonly title: string }> = {
  set: { icon: GoalIcon, title: "Set" },
  target: { icon: TargetIcon, title: "Changed the target" },
  note: { icon: MessageSquareIcon, title: "Note" },
  retired: { icon: ArchiveIcon, title: "Retired" },
  "brought-back": { icon: ArchiveRestoreIcon, title: "Brought back" },
};

function NextStep({
  entry,
  open,
  scope,
}: {
  readonly entry: GoalEntry;
  readonly open: ReadonlyArray<WorkRowView>;
  readonly scope: WorkScope;
}) {
  const next = goalNextStep(entry, open, scope);
  if (!next) return null;
  const action = next.action && ACTIONS[next.action];
  return (
    <section
      aria-label="What happens next"
      className="mt-4 flex min-h-11.5 flex-wrap items-center gap-x-4 gap-y-2.5 rounded-lg border bg-muted/40 px-3 py-2.5"
    >
      <p className="min-w-48 flex-1 text-sm">{next.sentence}</p>
      {action ? (
        <Button size="xs" onClick={() => pretend(`${action.label}: ${entry.goal.name}`)}>
          <action.icon />
          {action.label}
        </Button>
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
      icon: check.good ? CheckIcon : XIcon,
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
  const { measure } = goal;
  const { open, finished } = workTowards(goal, scope.project ? [scope.project] : product.projects);
  const key = goalAddress(entry);
  const since = measure.kind === "number" ? sinceLastMonth(measure) : null;
  return (
    <article
      aria-label={goal.name}
      className="h-full overflow-y-auto scrollbar-gutter-both bg-background"
    >
      <div className="mx-auto max-w-3xl pb-6">
        <div className="flex min-h-10 items-center gap-3 pt-1 pr-2 pl-4 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1">{product.name} / Goal</span>
          <span>Example data</span>
          <Menu>
            <MenuTrigger
              render={<Button size="icon-xs" variant="ghost" />}
              aria-label="More for this Goal"
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem
                onClick={() =>
                  pretend(`${goal.retired ? "Brought back" : "Retired"}: ${goal.name}`)
                }
              >
                {goal.retired ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
                <MenuItemLabel>{goal.retired ? "Bring back" : "Retire"}</MenuItemLabel>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
        <header className="px-4 pt-1 pb-4">
          <h2 className="text-base leading-snug font-semibold [overflow-wrap:anywhere]">
            {goal.name}
          </h2>
          <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{goal.why}</p>
          {goal.retired ? null : (
            <section aria-label="How it is going" className="mt-5">
              <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="flex items-center gap-2 text-lg leading-tight font-semibold">
                  <GoalStatusIcon goal={goal} className="size-5" />
                  {GOAL_STATUS[statusOf(goal)]}
                </span>
                {measure.kind === "number" ? (
                  <span className="text-sm tabular-nums">{nowAndTarget(measure)}</span>
                ) : null}
              </p>
              {measure.kind === "number" ? (
                <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                  {since ? `${since}. ` : ""}
                  {measuredWhen(measure)}.
                </p>
              ) : measure.kind === "by-hand" ? (
                <p className="mt-1.5 text-xs text-muted-foreground">
                  No number can say this, so a person checks it.
                </p>
              ) : null}
            </section>
          )}
          <NextStep entry={entry} open={open} scope={scope} />
        </header>
        {measure.kind === "number" ? (
          <div className="px-4 pt-2 pb-5">
            <GoalChart name={goal.name} measure={measure} finished={finished} />
          </div>
        ) : null}
        {goal.retired && open.length === 0 ? null : (
          <PullRequestSection title="Working on it" openKey={`moorage:goal:${key}:open`}>
            {open.length === 0 ? (
              <p className="text-sm text-muted-foreground">No open work points to this Goal.</p>
            ) : (
              <div className="flex flex-col">
                {open.map((row) => (
                  <ItemLink
                    key={itemKey(row)}
                    row={row}
                    onOpen={onOpen}
                    current={selected === itemKey(row)}
                  />
                ))}
              </div>
            )}
          </PullRequestSection>
        )}
        {finished.length > 0 ? (
          <PullRequestSection title="What helped" openKey={`moorage:goal:${key}:helped`}>
            {measure.kind === "number" ? (
              <p className="pb-2 text-xs text-muted-foreground">
                What was measured before and after each one landed. Other things changed in those
                weeks too.
              </p>
            ) : null}
            <ol className="flex flex-col">
              {finished.map(({ row, landed, number }) => (
                <li key={number} value={number} className="flex items-start gap-3">
                  {measure.kind === "number" ? (
                    <span className="mt-2 grid size-4 shrink-0 place-items-center rounded-full border border-foreground/60 text-3xs tabular-nums">
                      {number}
                    </span>
                  ) : null}
                  <div className="flex min-w-0 flex-1 flex-col">
                    <ItemLink
                      row={row}
                      onOpen={onOpen}
                      current={selected === itemKey(row)}
                      note={[`Landed ${timeAgo(landed)}`, changeAfter(measure, landed)]
                        .filter(Boolean)
                        .join(": ")}
                    />
                  </div>
                </li>
              ))}
            </ol>
          </PullRequestSection>
        ) : null}
        <PullRequestSection title="Activity" openKey={`moorage:goal:${key}:activity`}>
          <Activity
            events={goal.events}
            checks={measure.kind === "by-hand" ? measure.checks : []}
          />
        </PullRequestSection>
      </div>
    </article>
  );
}
