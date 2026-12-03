import { T, useGT } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";

export interface HunkRationaleProps {
  /** The agent's recorded reasoning for this hunk; empty or absent means none was recorded. */
  readonly rationale?: string | null;
  /** Optional hunk label used in the accessible toggle name and above the rationale. */
  readonly label?: string;
  readonly className?: string;
}

export function HunkRationale({ rationale, label, className }: HunkRationaleProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const text = typeof rationale === "string" ? rationale.trim() : "";
  const toggleLabel = open
    ? gt`Hide rationale`
    : label
      ? gt`Show rationale for ${{ label }}`
      : gt`Show rationale`;

  return (
    <div className={cn("inline-block", className)}>
      <button
        type="button"
        aria-expanded={open}
        aria-label={toggleLabel}
        onClick={() => setOpen((current) => !current)}
        className="rounded px-1 py-0.5 text-[11px] text-muted-foreground hover:bg-muted/50 hover:text-foreground"
      >
        {open ? <T>Hide rationale</T> : <T>Why this change</T>}
      </button>
      {open ? (
        <div className="mt-1 max-w-prose rounded border border-border/60 bg-muted/30 px-2 py-1.5 text-xs">
          {label ? <div className="mb-1 truncate text-[11px] text-muted-foreground">{label}</div> : null}
          {text ? (
            <p className="whitespace-pre-wrap break-words text-foreground">{text}</p>
          ) : (
            <p className="text-muted-foreground">
              <T>No rationale recorded for this hunk.</T>
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}
