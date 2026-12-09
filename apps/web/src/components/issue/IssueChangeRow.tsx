import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import type { IssueChangeLine } from "./issueChangeLines.logic";

const LINKS_SHOWN = 4;
const FROM = "text-muted-foreground line-through decoration-muted-foreground/50";
const TO = "rounded bg-muted px-1.5 py-px font-medium text-foreground break-words";

/** One change as a muted field name and its values; an event with no field keeps its sentence. */
export function IssueChangeRow({
  line,
  sentence,
  className,
}: {
  line: IssueChangeLine;
  /** The sentence for a `sentence` line, already linked to its source where it has one. */
  sentence: (line: Extract<IssueChangeLine, { kind: "sentence" }>) => ReactNode;
  className?: string;
}) {
  const gt = useGT();
  if (line.kind === "sentence") return <div className={className}>{sentence(line)}</div>;
  const names = { state: gt`State`, assignee: gt`Assignee`, label: gt`Label` };
  const label =
    line.kind === "link"
      ? line.added
        ? gt`Linked ${{ field: line.field.toLowerCase() }}`
        : gt`Unlinked ${{ field: line.field.toLowerCase() }}`
      : line.named
        ? line.field
        : names[line.field as keyof typeof names];
  return (
    <div className={cn("flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5", className)}>
      <span className="shrink-0 text-muted-foreground">{label}</span>
      {line.kind === "link" ? (
        <span
          title={line.targets.length > LINKS_SHOWN ? line.targets.join(", ") : undefined}
          className={cn(line.added ? "text-foreground" : FROM)}
        >
          {line.targets.slice(0, LINKS_SHOWN).join(", ")}
          {line.targets.length > LINKS_SHOWN
            ? gt` +${{ count: line.targets.length - LINKS_SHOWN }} more`
            : ""}
        </span>
      ) : (
        <>
          {line.from === null ? null : <span className={FROM}>{line.from}</span>}
          {line.from !== null && line.to !== null ? (
            <span className="text-muted-foreground">→</span>
          ) : null}
          {line.to === null ? (
            line.from === null ? null : (
              <span className="text-muted-foreground">{gt`removed`}</span>
            )
          ) : (
            <span className={TO}>{line.to}</span>
          )}
        </>
      )}
    </div>
  );
}
