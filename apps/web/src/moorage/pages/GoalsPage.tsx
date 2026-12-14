/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { TargetIcon } from "lucide-react";
import { lazy, Suspense } from "react";

import { PageEmptyState } from "~/components/PageEmptyState";
import { Button } from "~/components/ui/button";
import { trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import { goalAddress, type GoalView as GoalEntry } from "../goals/goal";
import { pretend } from "../panel/pretend";
import type { WorkScope } from "../products/data";
import type { WorkRowView } from "../products/model";

// Its sections are those of T3 Code's pull request panel, which the app loads only when needed.
const GoalView = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("../goals/GoalView").then((module) => ({ default: module.GoalView })),
  ),
);

function NoGoals() {
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <PageEmptyState
        icon={<TargetIcon />}
        title="No Goals yet"
        description="A Goal says what should always be true of a Product, such as that it opens fast, and shows how it is going."
      >
        <Button size="sm" onClick={() => pretend("New Goal")}>
          New Goal
        </Button>
      </PageEmptyState>
    </div>
  );
}

export function GoalsMain({
  goal,
  scope,
  selected,
  onOpen,
}: {
  readonly goal: GoalEntry | null;
  readonly scope: WorkScope;
  /** The open item beside it, as `project:number`. */
  readonly selected: string | null;
  readonly onOpen: (row: WorkRowView) => void;
}) {
  if (!goal) return <NoGoals />;
  return (
    <Suspense>
      <GoalView
        key={goalAddress(goal)}
        entry={goal}
        scope={scope}
        selected={selected}
        onOpen={onOpen}
      />
    </Suspense>
  );
}
