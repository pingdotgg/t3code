import type { SlackContextRecord } from "@t3tools/contracts";
import { Slack } from "lucide-react";
import type { JSX } from "react";

import { ContextChip, ContextChipLabel } from "~/components/ContextChip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

export function SlackContextChip(props: {
  readonly record: Pick<SlackContextRecord, "label" | "channelId" | "threadTs" | "permalink">;
  readonly copyMarkdown?: string | undefined;
  readonly onOpen?: (() => void) | undefined;
}): JSX.Element {
  const { label, permalink } = props.record;
  const render = props.onOpen ? (
    <button type="button" onClick={props.onOpen} />
  ) : permalink ? (
    <a href={permalink} target="_blank" rel="noopener noreferrer" />
  ) : undefined;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind="slack"
            render={render}
            tabIndex={render ? undefined : 0}
            data-markdown-copy={props.copyMarkdown}
            className="no-underline"
          >
            <Slack aria-hidden />
            <ContextChipLabel>{label}</ContextChipLabel>
          </ContextChip>
        }
      />
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}
