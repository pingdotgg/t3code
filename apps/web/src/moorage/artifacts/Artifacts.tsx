/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";

import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { useRightPanelStore } from "~/rightPanelStore";
import { moorageSurface } from "../panel/surface";
import { ArtifactRow } from "./ArtifactRow";
import { inThread, KINDS, type Artifact } from "./sample";
import { Picture } from "./Scenes";

/** @public A thread lists its artifacts with the same row. */
export { ArtifactRow } from "./ArtifactRow";
export { ArtifactView } from "./ArtifactView";

export function openArtifactBeside(threadRef: ScopedThreadRef, artifact: Artifact) {
  useRightPanelStore
    .getState()
    .openMoorage(threadRef, moorageSurface("artifact", String(artifact.number), artifact.title));
}

/** A thread's side panel: what was made in this thread. */
export function ThreadArtifacts({ threadRef }: { threadRef: ScopedThreadRef }) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2 text-sm">
        <span className="font-semibold">Made in this thread</span>
        <span className="text-xs text-muted-foreground">{inThread.length}</span>
        <span className="flex-1" />
        <Button size="sm" variant="ghost-muted">
          See all
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        {inThread.map((entry) => (
          <ArtifactRow
            key={entry.number}
            artifact={entry}
            onOpen={(next) => openArtifactBeside(threadRef, next)}
          />
        ))}
      </ScrollArea>
    </div>
  );
}

/** Under an agent's reply: what that turn made. */
export function MadeHere({ threadRef }: { threadRef: ScopedThreadRef | undefined }) {
  return (
    <div className="mt-3 grid grid-cols-3 gap-2">
      {inThread.map((entry) => {
        const { icon: Icon } = KINDS[entry.kind];
        return (
          <button
            key={entry.number}
            type="button"
            onClick={() => threadRef && openArtifactBeside(threadRef, entry)}
            className="min-w-0 overflow-hidden rounded-lg border bg-card text-left hover:bg-accent/40"
          >
            <Picture artifact={entry} className="aspect-[16/9] w-full border-b" />
            <span className="flex items-center gap-2 px-2.5 py-2 text-xs">
              <Icon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{entry.title}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
