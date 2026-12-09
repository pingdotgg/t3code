import { useGT } from "gt-react";

import { itemSegments, plainLine } from "./dailySummary.logic";

/** One line of a saved update, each `#1234` in it a link that opens the item. */
export function DailyLine({
  line,
  onOpenItem,
}: {
  line: string;
  onOpenItem: (id: string) => void;
}) {
  const gt = useGT();
  return (
    <>
      {itemSegments(plainLine(line)).map((segment, index) =>
        segment.kind === "text" ? (
          // oxlint-disable-next-line react/no-array-index-key -- segments of one fixed line
          <span key={index}>{segment.text}</span>
        ) : (
          <button
            // oxlint-disable-next-line react/no-array-index-key -- segments of one fixed line
            key={index}
            type="button"
            aria-label={gt`Open item ${{ id: segment.id }}`}
            onClick={() => onOpenItem(segment.id)}
            className="rounded font-mono tabular-nums underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {segment.text}
          </button>
        ),
      )}
    </>
  );
}
