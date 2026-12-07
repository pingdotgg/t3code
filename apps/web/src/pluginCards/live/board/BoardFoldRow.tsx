import type { PluginBoardLane } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { Fragment } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";

import type { BoardFoldSides } from "./boardFold.logic";

const sides = ["left", "right"] as const;

export function BoardFoldRow({
  folded,
  labels,
  count,
  onReveal,
}: {
  readonly folded: BoardFoldSides;
  readonly labels: Readonly<Record<PluginBoardLane, string>>;
  readonly count: (lane: PluginBoardLane) => number;
  readonly onReveal: (lane: PluginBoardLane, side: keyof BoardFoldSides) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex h-7 min-w-0 items-center gap-3 overflow-x-auto px-1 [scrollbar-width:none] sm:h-6 @min-[1096px]/board:hidden">
      {sides.map((side) => {
        const lanes = folded[side];
        if (lanes.length === 0) return null;
        return (
          <div
            key={side}
            role="group"
            aria-label={
              side === "left"
                ? gt("Columns out of view on the left")
                : gt("Columns out of view on the right")
            }
            className={cn(
              "flex shrink-0 items-center text-muted-foreground",
              side === "right" && "ml-auto",
            )}
          >
            {lanes.map((lane, index) => (
              <Fragment key={lane}>
                {index > 0 ? <span aria-hidden>{" · "}</span> : null}
                <Button
                  variant="ghost-muted"
                  size="xs"
                  onMouseDown={(event) => {
                    // A lane that disappears before the click must leave focus where it was.
                    event.preventDefault();
                  }}
                  onClick={() => onReveal(lane, side)}
                >
                  {side === "left" && index === 0 ? <ChevronLeftIcon aria-hidden /> : null}
                  {gt("{lane} {count}", { lane: labels[lane], count: count(lane) })}
                  {side === "right" && index === lanes.length - 1 ? (
                    <ChevronRightIcon aria-hidden />
                  ) : null}
                </Button>
              </Fragment>
            ))}
          </div>
        );
      })}
    </div>
  );
}
