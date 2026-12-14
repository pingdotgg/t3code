/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { Badge } from "~/components/ui/badge";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { lookOf, type Artifact } from "./sample";
import { ArtifactPicture } from "./thread/ArtifactPicture";
import type { ReactNode } from "react";

const LINE = "flex w-full min-w-0 items-center gap-3 px-4 text-left";
const COLUMN = {
  number: "w-9 shrink-0",
  kind: "w-26 shrink-0",
  from: "hidden w-52 shrink-0 truncate @3xl/row:block",
  by: "hidden w-16 shrink-0 truncate @4xl/row:block",
  size: "hidden w-18 shrink-0 @4xl/row:block",
  made: "hidden w-12 shrink-0 @2xl/row:block",
} as const;

/** The names of the columns, above a list of artifacts. */
export function ArtifactHead() {
  return (
    <div className="@container/row sticky top-0 z-[1] bg-background">
      <div className={cn(LINE, "h-9 border-b text-xs text-muted-foreground @max-lg/row:hidden")}>
        <span className={COLUMN.number}>ID</span>
        <span className="min-w-0 flex-1">Title</span>
        <span className={COLUMN.kind}>Kind</span>
        <span className={COLUMN.from}>Made in</span>
        <span className={COLUMN.by}>By</span>
        <span className={COLUMN.size}>Size</span>
        <span className={COLUMN.made}>Made</span>
      </div>
    </div>
  );
}

/** An artifact in any list, the same on its page and beside a thread. */
export function ArtifactRow<Entry extends Artifact>({
  artifact,
  selected = false,
  age,
  onOpen,
  ...drag
}: {
  readonly artifact: Entry;
  readonly selected?: boolean;
  readonly age?: ReactNode;
  readonly onOpen: (artifact: Entry) => void;
} & Pick<React.ComponentProps<"button">, "draggable" | "onDragStart">) {
  const { icon: Icon, label } = lookOf(artifact);
  return (
    <div className="@container/row">
      <button
        type="button"
        {...drag}
        data-artifact={artifact.number}
        aria-current={selected ? "true" : undefined}
        onClick={() => onOpen(artifact)}
        className={cn(
          LINE,
          "h-10 border-b text-sm text-muted-foreground outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @max-lg/row:h-auto @max-lg/row:flex-wrap @max-lg/row:gap-y-1 @max-lg/row:py-2.5",
          selected && "bg-accent text-accent-foreground hover:bg-accent",
        )}
      >
        <span className={cn(COLUMN.number, "tabular-nums @max-lg/row:w-auto @max-lg/row:text-xs")}>
          {/* A thread's own file has no number until the server keeps it. */}
          {artifact.number > 0 ? artifact.number : null}
          <span className="@lg/row:hidden">
            {artifact.number > 0 ? " · " : null}
            {label}
          </span>
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-2.5 text-foreground @max-lg/row:order-last @max-lg/row:basis-full">
          <ArtifactPicture artifact={artifact} className="h-6 w-9.5 shrink-0 rounded-sm border" />
          <SharedTooltipTrigger
            render={<span className="min-w-0 truncate" />}
            label={artifact.title}
          >
            {artifact.title}
          </SharedTooltipTrigger>
          {artifact.running ? (
            <span className="inline-flex shrink-0 rounded-sm bg-background">
              <Badge variant="success">Running</Badge>
            </span>
          ) : null}
        </span>
        <span className={cn(COLUMN.kind, "flex items-center gap-1.5 @max-lg/row:hidden")}>
          <Icon aria-hidden className="size-4 shrink-0" />
          <span className="truncate">{label}</span>
        </span>
        <span className={COLUMN.from}>{artifact.thread ?? "Added by hand"}</span>
        <span className={COLUMN.by}>{artifact.by}</span>
        <span className={COLUMN.size}>{artifact.size}</span>
        <span className={cn(COLUMN.made, "tabular-nums")}>{age ?? artifact.age}</span>
      </button>
    </div>
  );
}
