import { GlobeIcon } from "lucide-react";
import { useGT } from "gt-react";

import { ContextChip, ContextChipLabel } from "./ContextChip";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** Inline chip for a mention of the built-in browser, in the composer and in sent messages. */
export function BrowserContextChip(props: { label: string; copyMarkdown?: string }) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          kind="browser"
          tabIndex={0}
          aria-label={gt("Browser, {label}", { label: props.label })}
          data-markdown-copy={props.copyMarkdown}
        >
          <GlobeIcon aria-hidden="true" className="size-[1em] self-center" />
          <ContextChipLabel>{props.label}</ContextChipLabel>
        </ContextChip>
      }
      label={gt("The agent works in T3 Code's built-in browser")}
    />
  );
}
