import type { FinishedStepMarks } from "@t3tools/contracts/settings";
import { TraceSignal } from "../chat/TraceSignal";
import { cn } from "../../lib/utils";

export function ChatWidthPreview({ width }: { width: "comfortable" | "wide" | "full" }) {
  return (
    <span className="flex h-24 @max-[28rem]/settings-row:h-16 @max-[28rem]/settings-row:p-1 items-stretch rounded-md border border-border/60 bg-background p-2 shadow-xs">
      <span
        className={cn(
          "mx-auto flex flex-col gap-1 @max-[28rem]/settings-row:gap-0.5",
          width === "comfortable" ? "w-3/5" : width === "wide" ? "w-4/5" : "w-full",
        )}
      >
        <span className="mb-1 h-3 w-2/3 self-end rounded-sm bg-foreground/10" />
        <span className="h-1 w-full rounded-full bg-foreground/25" />
        <span className="h-1 w-5/6 rounded-full bg-foreground/25" />
        <span className="h-1 w-1/2 rounded-full bg-foreground/25" />
        <span className="mt-auto flex h-5 items-center justify-between rounded-md border border-foreground/15 px-1.5">
          <span className="h-1 w-1/3 rounded-full bg-foreground/15" />
          <span className="size-2 rounded-full bg-foreground/70" />
        </span>
      </span>
    </span>
  );
}

const finishedSteps = [
  { pattern: "think", icon: "brain", width: "w-1/3" },
  { pattern: "look", icon: "search", width: "w-3/5" },
  { pattern: "command", icon: "terminal", width: "w-2/5" },
  { pattern: "work", icon: "square-pen", width: "w-1/2" },
] as const;

export function FinishedStepMarksPreview({ marks }: { marks: FinishedStepMarks }) {
  return (
    <span className="flex flex-col gap-2 rounded-md border border-border/60 bg-background p-3 shadow-xs">
      {finishedSteps.map(({ pattern, icon, width }) => (
        <span key={pattern} className="flex items-center gap-2">
          <TraceSignal pattern={pattern} icon={icon} finishedAs={marks} />
          <span className={cn("h-1 rounded-full bg-foreground/25", width)} />
        </span>
      ))}
    </span>
  );
}

const declaration = "  const config = {";
const removed = "−   retries: ";
const added = "+   retries: ";

function CodeSample({ side }: { side: "old" | "new" | "both" }) {
  return (
    // `w-0` keeps the unwrapped code from setting the choice's minimum width on a narrow page.
    <span className="flex w-0 min-w-0 flex-1 flex-col justify-center overflow-hidden font-mono text-2xs leading-5 whitespace-pre">
      <span className="px-2 text-muted-foreground">{declaration}</span>
      {side !== "new" && (
        <span className="bg-diff-deletion/10 px-2 text-diff-deletion-foreground">
          {removed}
          <span className="rounded-sm bg-diff-deletion/15">1</span>,
        </span>
      )}
      {side !== "old" && (
        <span className="bg-diff-addition/10 px-2 text-diff-addition-foreground">
          {added}
          <span className="rounded-sm bg-diff-addition/15">3</span>,
        </span>
      )}
      <span className="px-2 text-muted-foreground">{"  }"}</span>
    </span>
  );
}

export function DiffLayoutPreview({ split }: { split: boolean }) {
  return (
    <span
      dir="ltr"
      className="flex h-24 divide-x divide-border/60 overflow-hidden rounded-md border border-border/60 bg-background text-start shadow-xs"
    >
      {split ? (
        <>
          <CodeSample side="old" />
          <CodeSample side="new" />
        </>
      ) : (
        <CodeSample side="both" />
      )}
    </span>
  );
}
