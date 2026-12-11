import { useGT, useMessages } from "gt-react";
import { spaceAgentButtonLabel, spaceRowAgentRunKey } from "@t2code/client-runtime/spaces";
import { PlayIcon } from "lucide-react";
import { useState, type SyntheticEvent } from "react";
import type { SpaceKnownDatabaseProperty, SpacePageId } from "@t2code/contracts/spaces";

import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import type { CellValueVariant } from "../primitives/CellValue";
import { useRowAgentRuns } from "./RowAgentRunContext";
import { RowAgentRunChip } from "./RowAgentRunChip";
import { RowAgentRunPanel } from "./RowAgentRunPanel";

type AgentButtonProperty = Extract<SpaceKnownDatabaseProperty, { type: "agent_button" }>;

// The button lives inside rows, cards and cells that open, drag or select on these events.
const stop = (event: SyntheticEvent) => event.stopPropagation();
const STOPPERS = {
  onClick: stop,
  onDoubleClick: stop,
  onPointerDown: stop,
  onMouseDown: stop,
  onTouchStart: stop,
  onKeyDown: stop,
};

/** A Run agent property's button and the status of its latest run on this row. */
export function RowAgentButton({
  known,
  rowId,
  variant,
  fieldId,
}: {
  readonly known: AgentButtonProperty;
  readonly rowId: SpacePageId;
  readonly variant: CellValueVariant;
  readonly fieldId?: string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const context = useRowAgentRuns();
  const [open, setOpen] = useState(false);
  if (context === null) return null;
  const label = spaceAgentButtonLabel({ label: known.config.label ?? null }, resolve);
  const run = context.runs.get(spaceRowAgentRunKey(rowId, known.id));
  const reason = context.template
    ? gt`Not available in templates`
    : known.config.prompt.trim() === ""
      ? gt`Add a prompt in this property's settings first.`
      : undefined;
  // A card is one button already, so its Run agent button cannot be a second one inside it.
  const nested = variant === "card";
  return (
    <span className="flex min-w-0 items-center gap-1.5" {...STOPPERS}>
      <Tooltip disabled={reason === undefined}>
        <TooltipTrigger render={<span className="inline-flex min-w-0" />}>
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
              nativeButton={!nested}
              disabled={reason !== undefined}
              {...(fieldId === undefined ? {} : { "data-row-field": fieldId })}
              render={
                nested ? (
                  <Button variant="outline" size="micro" render={<span />} />
                ) : (
                  <Button variant="outline" size="micro" />
                )
              }
            >
              <PlayIcon />
              <span className="truncate">{label}</span>
            </PopoverTrigger>
            <PopoverPopup align="start" width="md">
              <RowAgentRunPanel
                environmentId={context.environmentId}
                dataSourceId={context.dataSourceId}
                rowId={rowId}
                propertyId={known.id}
                label={label}
                prompt={known.config.prompt}
                canRun={context.canRun}
                onDone={() => setOpen(false)}
              />
            </PopoverPopup>
          </Popover>
        </TooltipTrigger>
        <TooltipPopup>{reason}</TooltipPopup>
      </Tooltip>
      {run === undefined ? null : (
        <RowAgentRunChip environmentId={context.environmentId} run={run} nested={nested} />
      )}
    </span>
  );
}
