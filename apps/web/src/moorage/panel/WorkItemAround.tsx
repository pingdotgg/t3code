/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { FlagIcon, GoalIcon, MessageSquareIcon } from "lucide-react";
import type { ReactNode } from "react";

import { pullRequestChecksStatePresentation } from "~/components/pullRequest/pullRequestPresentation";
import { useMessages } from "gt-react";
import { goalOfItem, type GoalView } from "../goals/goal";
import { workOf, type MilestoneView, type WorkRowView } from "../products/model";
import { useProducts } from "../products/store";
import { findItem, projectItem } from "./workItem";
import { ItemLink, type ItemActions } from "./WorkItemOverview";

const THREAD_STATE = {
  working: "is working",
  waiting: "is waiting for you",
  finished: "has finished",
} as const;

function Group({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3 className="pb-1 text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function Entry({
  icon,
  title,
  note,
  onOpen,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly note?: string;
  readonly onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="-mx-2 flex items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&_svg]:mt-0.5 [&_svg]:size-3.5 [&_svg]:shrink-0"
    >
      {icon}
      <span className="min-w-0 flex-1">
        {title}
        {note ? <span className="block text-xs text-muted-foreground">{note}</span> : null}
      </span>
    </button>
  );
}

function Items({
  title,
  rows,
  open,
}: {
  readonly title: string;
  readonly rows: ReadonlyArray<WorkRowView | undefined>;
  readonly open: (row: WorkRowView) => void;
}) {
  const found = rows.filter((row) => row !== undefined);
  return found.length === 0 ? null : (
    <Group title={title}>
      {found.map((row) => (
        <ItemLink key={`${row.project.slug}:${row.number}`} row={row} onOpen={open} />
      ))}
    </Group>
  );
}

/** Everything around an item: who works on it, what it belongs to and what it touches. */
export function WorkItemAround({
  row,
  open,
  pretend,
  openMilestone,
  openGoal,
}: ItemActions & {
  readonly row: WorkRowView;
  readonly openMilestone: (milestone: MilestoneView) => void;
  readonly openGoal: (goal: GoalView) => void;
}) {
  const resolve = useMessages();
  const products = useProducts();
  const { record, project } = row;
  const goal = goalOfItem(products, row);
  const milestones = workOf([project]).milestones.filter((entry) =>
    entry.numbers.includes(row.number),
  );
  return (
    <div className="flex flex-col gap-5">
      {record.threads ? (
        <Group title="Threads">
          {record.threads.map((thread) => (
            <Entry
              key={thread.title}
              icon={<MessageSquareIcon aria-hidden className="text-muted-foreground" />}
              title={thread.title}
              note={`${thread.agent} ${THREAD_STATE[thread.state]}`}
              onOpen={() => pretend(thread.title)}
            />
          ))}
        </Group>
      ) : null}
      {record.pullRequests ? (
        <Group title="Pull requests">
          {record.pullRequests.map((pullRequest) => {
            const checks = pullRequestChecksStatePresentation(pullRequest.checks, resolve);
            return (
              <Entry
                key={pullRequest.number}
                icon={<checks.Icon aria-hidden className={checks.toneClassName} />}
                title={pullRequest.title}
                note={`${pullRequest.number} · ${pullRequest.state === "open" ? "Open" : "Merged"} · ${checks.label}`}
                onOpen={() => pretend(`Pull request ${pullRequest.number}`)}
              />
            );
          })}
        </Group>
      ) : null}
      {milestones.length > 0 ? (
        <Group title="Milestone">
          {milestones.map((milestone) => (
            <Entry
              key={milestone.key}
              icon={<FlagIcon aria-hidden className="text-muted-foreground" />}
              title={milestone.title}
              onOpen={() => openMilestone(milestone)}
            />
          ))}
        </Group>
      ) : null}
      {goal ? (
        <Group title="Goal">
          <Entry
            icon={<GoalIcon aria-hidden className="text-muted-foreground" />}
            title={goal.goal.name}
            onOpen={() => openGoal(goal)}
          />
        </Group>
      ) : null}
      <Items title="Feature" rows={[projectItem(project, record.feature)]} open={open} />
      <Items title="Found in" rows={[projectItem(project, record.foundIn)]} open={open} />
      <Items
        title="Related"
        rows={(record.related ?? []).map((key) => findItem(products, key))}
        open={open}
      />
      {record.findings ? (
        <Group title="Findings">
          <ul className="flex flex-col gap-1.5 text-sm">
            {record.findings.map((finding) => (
              <li key={finding}>{finding}</li>
            ))}
          </ul>
        </Group>
      ) : null}
    </div>
  );
}
