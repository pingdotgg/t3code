/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { ChevronRightIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import { pretend } from "../panel/pretend";
import { PageSidebarChoices, PageSidebarSection } from "../sidebar/PageSidebar";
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
  readonly onChoose: (address: number) => void;
}) {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const retiredChosen = chosen?.goal.retired ? goalAddress(chosen) : null;
  const [unfolded, setUnfolded] = useState(retiredChosen !== null);
  const [revealed, setRevealed] = useState(retiredChosen);
  // Choosing a retired Goal, also by its address, shows it once; after that the fold is the person's.
  if (revealed !== retiredChosen) {
    setRevealed(retiredChosen);
    if (retiredChosen !== null) setUnfolded(true);
  }
  const choices = (entries: ReadonlyArray<GoalView>, title?: string) => (
    <PageSidebarChoices
      key={title}
      {...(title ? { title } : {})}
      value={chosen && String(goalAddress(chosen))}
      options={entries.map((entry) => ({
        value: String(goalAddress(entry)),
        label: entry.goal.name,
        icon: <GoalStatusIcon goal={entry.goal} className="size-4" />,
        ...(!entry.goal.retired
          ? { note: GOAL_STATUS[statusOf(entry.goal)] }
          : byProduct
            ? { note: entry.product.name }
            : {}),
      }))}
      onChange={(next) => onChoose(Number(next))}
    />
  );
  const current = goals.filter((entry) => !entry.goal.retired);
  const retired = goals.filter((entry) => entry.goal.retired);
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
      {/* Without any Goal, the page itself offers the first one. */}
      {current.length > 0 ? (
        <PageSidebarSection>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                onClick={() => {
                  pretend("New Goal");
                  if (isMobile) setOpenMobile(false);
                }}
              >
                <PlusIcon />
                <span>New Goal</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </PageSidebarSection>
      ) : null}
      {retired.length > 0 ? (
        <Collapsible open={unfolded} onOpenChange={setUnfolded}>
          <CollapsibleTrigger className="mx-2 flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground max-md:min-h-11 pointer-coarse:min-h-11">
            Retired · {retired.length}
            <ChevronRightIcon
              aria-hidden
              className={cn("size-3.5 transition-transform", unfolded && "rotate-90")}
            />
          </CollapsibleTrigger>
          <CollapsiblePanel>{choices(retired)}</CollapsiblePanel>
        </Collapsible>
      ) : null}
    </>
  );
}
