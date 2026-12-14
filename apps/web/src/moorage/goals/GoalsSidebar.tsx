/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { cn } from "~/lib/utils";
import { PageSidebarChoices } from "../sidebar/PageSidebar";
import { GOAL_STATUS, goalAddress, statusOf, type GoalView } from "./goal";
import { GoalStatusIcon } from "./GoalStatus";

/** A scope's Goals, by Product, with how each is going. Retired ones are folded away at the end. */
export function GoalsSidebar({
  goals,
  chosen,
  byProduct,
  onChoose,
}: {
  readonly goals: ReadonlyArray<GoalView>;
  readonly chosen: GoalView | null;
  /** Names the Product above its Goals, where several are listed. */
  readonly byProduct: boolean;
  readonly onChoose: (address: string) => void;
}) {
  const [unfolded, setUnfolded] = useState(false);
  const choices = (entries: ReadonlyArray<GoalView>, title?: string) => (
    <PageSidebarChoices
      key={title}
      {...(title ? { title } : {})}
      wrap
      value={chosen && goalAddress(chosen)}
      options={entries.map((entry) => ({
        value: goalAddress(entry),
        label: entry.goal.name,
        icon: <GoalStatusIcon goal={entry.goal} className="mt-0.5 size-4" />,
        ...(!entry.goal.retired
          ? { note: GOAL_STATUS[statusOf(entry.goal)] }
          : byProduct
            ? { note: entry.product.name }
            : {}),
      }))}
      onChange={onChoose}
    />
  );
  const current = goals.filter((entry) => !entry.goal.retired);
  const retired = goals.filter((entry) => entry.goal.retired);
  const open = unfolded || chosen?.goal.retired === true;
  return (
    <>
      {byProduct
        ? [...new Set(current.map((entry) => entry.product))].map((product) =>
            choices(
              current.filter((entry) => entry.product === product),
              product.name,
            ),
          )
        : current.length > 0
          ? choices(current, "Goals")
          : null}
      {retired.length > 0 ? (
        <Collapsible open={open} onOpenChange={setUnfolded}>
          <CollapsibleTrigger className="mx-2 flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
            Retired · {retired.length}
            <ChevronRightIcon
              aria-hidden
              className={cn("size-3.5 transition-transform", open && "rotate-90")}
            />
          </CollapsibleTrigger>
          <CollapsiblePanel>{choices(retired)}</CollapsiblePanel>
        </Collapsible>
      ) : null}
    </>
  );
}
