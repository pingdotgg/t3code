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
import { ArtifactView } from "../Artifacts";
import { KINDS } from "../sample";
import { ArtifactAge } from "./ArtifactAge";
import { ArtifactPicture } from "./ArtifactPicture";
import { dragArtifact, openThreadArtifact, threadArtifactsPage } from "./openArtifact";
import { referredArtifactByKey } from "./reference";
import { useThreadArtifacts, type ThreadArtifact } from "./threadArtifacts";

// T3 Code's file viewers load only when a file opens.
const FileArtifactView = lazy(() =>
  import("./FileArtifactView").then((module) => ({ default: module.FileArtifactView })),
);

function PanelRow({
  artifact,
  onOpen,
}: {
  readonly artifact: ThreadArtifact;
  readonly onOpen: () => void;
}) {
  const { icon: Icon, label } = KINDS[artifact.kind];
  return (
    <button
      type="button"
      {...dragArtifact(artifact)}
      onClick={onOpen}
      className="flex h-12 w-full min-w-0 cursor-pointer items-center gap-3 border-b px-4 text-left text-sm outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <ArtifactPicture artifact={artifact} className="h-8 w-12 shrink-0 rounded-sm border" />
      <span className="min-w-0 flex-1 truncate">{artifact.title}</span>
      <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
        <Icon aria-hidden className="size-3.5" />
        {label}
      </span>
      <span className="w-9 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
        <ArtifactAge artifact={artifact} />
      </span>
    </button>
  );
}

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
          {artifacts.length} in this thread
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
          <PanelRow
            key={artifact.key}
            artifact={artifact}
            onOpen={() => openThreadArtifact(threadRef, artifact)}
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
  return artifact.file === undefined ? (
    <ArtifactView artifact={artifact} list={list} onMove={move} onClose={close} />
  ) : (
    <Suspense>
      <FileArtifactView
        key={artifact.key}
        artifact={artifact}
        file={artifact.file}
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
