/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { FlagIcon, PlayIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useRightPanelStore } from "~/rightPanelStore";
import { cn } from "~/lib/utils";
import type { ProjectEntry } from "../products/data";
import { stateVariant, workOf, type WorkRowView } from "../products/model";
import { moorageSurface } from "./surface";

/** Moorage's states, in the order a Milestone shows them. */
const GROUPS: ReadonlyArray<{
  key: string;
  label: string;
  states: ReadonlyArray<WorkRowView["state"]>;
}> = [
  { key: "in_progress", label: "Building", states: ["in_progress"] },
  { key: "accepted", label: "Ready", states: ["accepted"] },
  { key: "proposed", label: "Proposed", states: ["proposed"] },
  { key: "landed", label: "Merged", states: ["landed"] },
  { key: "done", label: "Done", states: ["done"] },
];

export function MilestoneView({
  project,
  milestoneKey,
  threadRef,
  onRun,
}: {
  readonly project: ProjectEntry;
  readonly milestoneKey: string;
  readonly threadRef: ScopedThreadRef;
  /** Given where the Milestone is the page itself, which has no panel tab to close. */
  readonly onRun?: () => void;
}) {
  const { allRows, milestones } = workOf([project]);
  const [filter, setFilter] = useState<string | null>(null);
  const milestone = milestones.find((entry) => entry.key === milestoneKey);
  if (!milestone)
    return <p className="p-4 text-sm text-muted-foreground">This Milestone is gone.</p>;

  const members = allRows.filter((row) => milestone.numbers.includes(row.number));
  const groupOf = (row: WorkRowView) => GROUPS.find((group) => group.states.includes(row.state));
  const done = members.filter((row) => ["done", "landed"].includes(row.state)).length;
  const openItem = (row: WorkRowView) =>
    useRightPanelStore
      .getState()
      .openMoorage(
        threadRef,
        moorageSurface("work-item", `${project.slug}:${row.number}`, `${row.number} ${row.title}`),
      );
  const close = () =>
    useRightPanelStore
      .getState()
      .closeSurface(threadRef, `moorage:milestone:${project.slug}:${milestoneKey}`);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <FlagIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{milestone.title}</span>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {done} of {members.length} done
        </span>
        <Button
          size="xs"
          onClick={() => {
            if (onRun) return onRun();
            toastManager.add({
              type: "success",
              title: `Running ${milestone.title}`,
              description: "Prototype: the orchestrator thread isn't created yet.",
            });
          }}
        >
          <PlayIcon />
          Run
        </Button>
        {onRun ? null : (
          <Button size="icon-xs" variant="ghost" aria-label="Close" onClick={close}>
            <XIcon />
          </Button>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {milestone.outcome ? (
          <p className="border-b px-4 py-3 text-sm text-muted-foreground">{milestone.outcome}</p>
        ) : null}
        <div className="flex flex-wrap gap-1.5 border-b px-3 py-2">
          {GROUPS.map((group) => {
            const count = members.filter((row) => group.states.includes(row.state)).length;
            if (count === 0) return null;
            return (
              <button
                key={group.key}
                type="button"
                onClick={() => setFilter(filter === group.key ? null : group.key)}
                className={cn(
                  "flex min-w-20 flex-col rounded-md border px-2.5 py-1.5 text-left",
                  filter === group.key ? "border-primary bg-accent" : "hover:bg-accent/50",
                )}
              >
                <span className="text-base font-semibold tabular-nums">{count}</span>
                <span className="text-xs text-muted-foreground">{group.label}</span>
              </button>
            );
          })}
        </div>
        {GROUPS.filter((group) => filter === null || filter === group.key).map((group) => {
          const rows = members.filter((row) => groupOf(row)?.key === group.key);
          if (rows.length === 0) return null;
          return (
            <section key={group.key}>
              <h3 className="sticky top-0 bg-background px-4 pt-3 pb-1 text-xs font-medium text-muted-foreground">
                {group.label} · {rows.length}
              </h3>
              {rows.map((row) => (
                <button
                  key={row.number}
                  type="button"
                  onClick={() => openItem(row)}
                  className="flex h-9 w-full items-center gap-2 border-b px-4 text-left text-sm hover:bg-accent/40"
                >
                  <span className="w-12 shrink-0 text-xs tabular-nums text-muted-foreground">
                    {row.number}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{row.title}</span>
                  <Badge variant={stateVariant(row.state)}>{row.stateLabel}</Badge>
                </button>
              ))}
            </section>
          );
        })}
      </div>
    </div>
  );
}
