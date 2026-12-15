/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Link2OffIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { workOf } from "../products/model";
import { useProducts } from "../products/store";
import { WorkItemRow } from "../shared/WorkItemRow";
import { openWorkItemBeside } from "./MoorageSurfaceContent";
import { HOW_LABEL, tiedTo } from "./threadTies";
import { untieThread, useMayChangeWork } from "./workActions";
import { itemKey, itemName } from "./workItem";

/**
 * The thread's Work Items in T3 Code's Linked items, after its issues and pull requests, in the
 * rows of the Work list. `below` when something is listed above them.
 */
export function ThreadWorkItems({
  threadRef,
  below,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly below: boolean;
}) {
  const products = useProducts();
  const mayChange = useMayChangeWork();
  const here = tiedTo(threadRef);
  const tied = workOf(products.flatMap((product) => product.projects)).allRows.flatMap((row) => {
    const tie = row.threads?.find(here);
    return tie ? [{ row, tie }] : [];
  });
  if (tied.length === 0) return null;
  return (
    <section aria-label="Work Items" className="flex flex-col">
      <h2
        className={cn(
          "text-xs font-medium text-muted-foreground",
          below ? "mt-2 border-t border-border/60 px-3 pt-2 pb-1" : "px-2 py-1",
        )}
      >
        Work Items
      </h2>
      {tied.map(({ row, tie }) => (
        <div key={itemKey(row)} className="flex min-w-0 items-stretch">
          <div className="min-w-0 flex-1">
            <WorkItemRow
              row={row}
              aside={<span className="text-muted-foreground">{HOW_LABEL[tie.how]}</span>}
              onOpen={(next) => openWorkItemBeside(threadRef, next)}
            />
          </div>
          {mayChange ? (
            <div className="flex shrink-0 items-center border-b pr-2">
              <SharedTooltipTrigger
                label="Take off this thread"
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Take off this thread"
                    onClick={() =>
                      void untieThread(row, tie).then((problem) => {
                        if (problem)
                          toastManager.add({
                            type: "error",
                            title: `${itemName(row)} was not taken off the thread`,
                            description: problem.problem,
                          });
                      })
                    }
                  />
                }
              >
                <Link2OffIcon aria-hidden className="size-3.5" />
              </SharedTooltipTrigger>
            </div>
          ) : null}
        </div>
      ))}
    </section>
  );
}
