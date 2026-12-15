/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { EnvironmentId } from "@t3tools/contracts";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { ArtifactAge } from "./ArtifactAge";
import { ArtifactPicture } from "./ArtifactPicture";
import { lookOf, madeIn, sizeOf, type Artifact } from "./kinds";
import { SnapState } from "./SnapState";
import { useMakerName } from "./useMakerName";

const LINE = "flex w-full min-w-0 items-center gap-3 px-4 text-left";
const COLUMN = {
  number: "w-9 shrink-0",
  kind: "w-26 shrink-0",
  from: "hidden w-52 shrink-0 truncate @3xl/row:block",
  by: "hidden w-16 shrink-0 truncate @4xl/row:block",
  size: "hidden w-18 shrink-0 @4xl/row:block",
  made: "hidden w-16 shrink-0 whitespace-nowrap @2xl/row:block",
  action: "w-24 shrink-0",
} as const;

/** The names of the columns, above a list of artifacts. */
export function ArtifactHead({ bin = false }: { readonly bin?: boolean }) {
  return (
    <div className="@container/row sticky top-0 z-[1] bg-background">
      <div className={cn(LINE, "h-9 border-b text-xs text-muted-foreground @max-lg/row:hidden")}>
        <span className={COLUMN.number}>ID</span>
        <span className="min-w-0 flex-1">Title</span>
        <span className={COLUMN.kind}>Kind</span>
        <span className={COLUMN.from}>Made in</span>
        <span className={COLUMN.by}>By</span>
        <span className={COLUMN.size}>Size</span>
        <span className={COLUMN.made}>{bin ? "Removed" : "Made"}</span>
        {bin ? <span className={COLUMN.action} /> : null}
      </div>
    </div>
  );
}

/** An artifact in any list, the same on its page and beside a thread. */
export function ArtifactRow({
  environmentId,
  artifact,
  selected = false,
  onOpen,
  onBringBack,
  showsSnapState = false,
  ...drag
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly selected?: boolean;
  readonly onOpen: (artifact: Artifact) => void;
  /** Only for one in the bin, by somebody who may bring it back. */
  readonly onBringBack?: ((artifact: Artifact) => void) | undefined;
  /** Whether a Snap says that it is open or fixed. */
  readonly showsSnapState?: boolean;
} & Pick<React.ComponentProps<"button">, "draggable" | "onDragStart">) {
  const { icon: Icon, label } = lookOf(artifact);
  const by = useMakerName(environmentId, artifact);
  const row = (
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
        {artifact.number}
        <span className="@lg/row:hidden"> · {label}</span>
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-2.5 text-foreground @max-lg/row:order-last @max-lg/row:basis-full">
        <ArtifactPicture
          environmentId={environmentId}
          artifact={artifact}
          className="h-6 w-9.5 shrink-0 rounded-sm border"
        />
        <SharedTooltipTrigger render={<span className="min-w-0 truncate" />} label={artifact.title}>
          {artifact.title}
        </SharedTooltipTrigger>
        {showsSnapState ? <SnapState artifact={artifact} /> : null}
      </span>
      <span className={cn(COLUMN.kind, "flex items-center gap-1.5 @max-lg/row:hidden")}>
        <Icon aria-hidden className="size-4 shrink-0" />
        <span className="truncate">{label}</span>
      </span>
      <span className={COLUMN.from}>{madeIn(artifact)}</span>
      <span className={COLUMN.by}>{by}</span>
      <span className={COLUMN.size}>{sizeOf(artifact)}</span>
      <span className={cn(COLUMN.made, "tabular-nums")}>
        <ArtifactAge at={artifact.removedAt ?? artifact.madeAt} />
      </span>
      {onBringBack ? <span className={cn(COLUMN.action, "@max-lg/row:hidden")} /> : null}
    </button>
  );
  return (
    <div className="@container/row relative [contain-intrinsic-block-size:auto_40px] [content-visibility:auto]">
      {row}
      {onBringBack ? (
        <Button
          size="xs"
          variant="outline"
          className="absolute top-2 right-4"
          onClick={() => onBringBack(artifact)}
        >
          Bring back
        </Button>
      ) : null}
    </div>
  );
}
