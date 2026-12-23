import type { BrowserTabContextRecord } from "@t3tools/contracts/composerContext";
import { useGT } from "gt-react";
import { Globe2Icon } from "lucide-react";

import { ContextChip, ContextChipLabel } from "./ContextChip";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** Inline chip for an attached browser tab, in the composer and in sent messages. */
export function BrowserTabContextChip(props: {
  record: Pick<BrowserTabContextRecord, "label" | "url">;
  copyMarkdown?: string;
}) {
  const gt = useGT();
  const { label, url } = props.record;
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          kind="browser-tab"
          tabIndex={0}
          aria-label={gt`Browser tab, ${{ label }}`}
          data-markdown-copy={props.copyMarkdown}
        >
          <Globe2Icon />
          <ContextChipLabel dir="auto">{label}</ContextChipLabel>
        </ContextChip>
      }
      label={url ?? gt`Browser tab`}
    />
  );
}
