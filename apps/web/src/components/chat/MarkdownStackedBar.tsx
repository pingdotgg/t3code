import { formatTokens } from "@t3tools/shared/usageFormat";
import { useGT } from "gt-react";

import { ShareBar, type ShareBarSegment } from "../ui/share-bar";

/** A ```stacked-bar fence, drawn like the usage page's share bars. */
export function MarkdownStackedBar({
  segments,
}: {
  readonly segments: readonly ShareBarSegment[];
}) {
  const gt = useGT();
  return (
    <ShareBar
      className="my-3"
      label={gt`Stacked bar chart`}
      segments={segments}
      format={formatTokens}
      size="lg"
      legend="columns"
    />
  );
}
