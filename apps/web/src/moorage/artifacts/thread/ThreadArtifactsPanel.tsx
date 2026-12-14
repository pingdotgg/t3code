/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { PackageIcon } from "lucide-react";
import { lazy, Suspense } from "react";

import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { useRightPanelStore } from "~/rightPanelStore";
import { useThreadStatus } from "~/state/entities";
import type { MoorageSurface } from "../../panel/surface";
import { ArtifactRow } from "../ArtifactRow";
import { ArtifactView } from "../ArtifactView";
import { ArtifactAge } from "./ArtifactAge";
import { dragArtifact, openThreadArtifact, threadArtifactsPage } from "./openArtifact";
import { referredArtifactByKey } from "./reference";
import { useThreadArtifacts } from "./threadArtifacts";

// T3 Code's file viewers load only when a file opens.
const FileArtifactView = lazy(() =>
  import("./FileArtifactView").then((module) => ({ default: module.FileArtifactView })),
);

function ArtifactList({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const navigate = useNavigate();
  const artifacts = useThreadArtifacts(threadRef);
  if (artifacts.length === 0)
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 bg-background p-6 text-center">
        <PackageIcon aria-hidden className="size-6 text-muted-foreground" />
        <p className="text-sm font-medium">Nothing here yet</p>
        <p className="max-w-60 text-sm text-balance text-muted-foreground">
          Pages, pictures and files from this thread show up here.
        </p>
      </div>
    );
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b py-1.5 pr-2 pl-4 text-sm">
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {artifacts.length}
          {artifacts.some((entry) => entry.stored === undefined) ? " · Example data" : null}
        </span>
        <Button
          size="sm"
          variant="ghost-muted"
          onClick={() => void navigate(threadArtifactsPage(threadRef))}
        >
          Open in Artifacts
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        {artifacts.map((artifact) => (
          <ArtifactRow
            key={artifact.key}
            artifact={artifact}
            age={<ArtifactAge artifact={artifact} />}
            {...dragArtifact(artifact)}
            onOpen={(next) => openThreadArtifact(threadRef, next)}
          />
        ))}
      </ScrollArea>
    </div>
  );
}

function OpenArtifact({
  surface,
  threadRef,
}: {
  readonly surface: MoorageSurface;
  readonly threadRef: ScopedThreadRef;
}) {
  const artifacts = useThreadArtifacts(threadRef);
  const loading = useThreadStatus(threadRef) !== "live";
  // One from another thread can be open here too; it has no neighbours to walk to.
  const artifact =
    artifacts.find((entry) => entry.key === surface.key) ?? referredArtifactByKey(surface.key);
  if (artifact === undefined)
    return loading ? null : (
      <p className="p-4 text-sm text-muted-foreground">This is no longer in this thread.</p>
    );
  const list = artifacts.includes(artifact) ? artifacts : [artifact];
  const close = () => useRightPanelStore.getState().closeSurface(threadRef, surface.id);
  const move = (next: { readonly number: number }) => {
    const entry = list.find(({ number }) => number === next.number);
    if (entry) openThreadArtifact(threadRef, entry);
  };
  return artifact.stored === undefined ? (
    <ArtifactView artifact={artifact} list={list} onMove={move} onClose={close} />
  ) : (
    <Suspense>
      <FileArtifactView
        key={artifact.key}
        artifact={artifact}
        file={artifact.stored}
        list={list}
        threadRef={threadRef}
        onMove={move}
        onClose={close}
      />
    </Suspense>
  );
}

/** The two Artifacts tabs of a thread's side panel: everything it holds, or one of them. */
export function ThreadArtifactsPanel({
  surface,
  threadRef,
}: {
  readonly surface: MoorageSurface;
  readonly threadRef: ScopedThreadRef;
}) {
  return surface.view === "artifacts" ? (
    <ArtifactList threadRef={threadRef} />
  ) : (
    <OpenArtifact surface={surface} threadRef={threadRef} />
  );
}
