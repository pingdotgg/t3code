import { externalLinkLabel } from "@t3tools/shared/externalLinkLabel";

import { ContextChipShell } from "../contextChipParts";
import { MarkdownLinkFavicon } from "./MarkdownExternalLink";

/** A known service's URL by its short label, as the sent message shows it. */
export function ExternalLinkChip({ href, tooltip }: { href: string; tooltip?: string }) {
  const short = externalLinkLabel(href);
  if (short === null) return href;
  return (
    <ContextChipShell
      dir="auto"
      icon={<MarkdownLinkFavicon host={short.iconHost} className="shrink-0" />}
      label={short.label}
      tooltip={tooltip}
    />
  );
}
