import { useMessages, type Msg } from "gt-react";
import type { ReactNode } from "react";

import { ShareBar } from "../ui/share-bar";

export interface ShareSegment {
  readonly label: string | Msg;
  readonly value: number;
  readonly color: string;
}

export function UsageShareBar({
  label,
  segments,
  format,
  aside,
}: {
  readonly label: string;
  readonly segments: readonly ShareSegment[];
  readonly format: (value: number) => string;
  readonly aside?: ReactNode;
}) {
  const m = useMessages();
  if (!segments.some((segment) => segment.value > 0)) return null;

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-medium text-foreground">{label}</h3>
        {aside}
      </div>
      <ShareBar
        label={label}
        segments={segments.map((segment) => ({
          ...segment,
          key: m(segment.label),
          label: m(segment.label),
        }))}
        format={format}
      />
    </div>
  );
}
