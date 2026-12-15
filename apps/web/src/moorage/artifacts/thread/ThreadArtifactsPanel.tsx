/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { PackageIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { useRightPanelStore } from "~/rightPanelStore";
import type { MoorageSurface } from "../../panel/surface";
import { ArtifactRow } from "../ArtifactRow";
import { total, useArtifactList } from "../data";
import { OpenArtifact } from "../OpenArtifact";
import { ReadMore } from "../ReadMore";
import { dragArtifact, openThreadArtifact, threadArtifactsPage } from "./openArtifact";

function ArtifactList({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const navigate = useNavigate();
  const { environmentId, threadId } = threadRef;
  const { artifacts, counts, error, readMore, retry } = useArtifactList(environmentId, {
    threadId,
    newest: true,
  });
  if (counts === null)
    return (
      <div
        role="status"
        className="flex h-full flex-col items-start gap-3 bg-background p-4 text-sm text-muted-foreground"
      >
        {error ?? "Loading artifacts…"}
        {error === null ? null : (
          <Button size="sm" variant="outline" onClick={retry}>
            Retry
          </Button>
        )}
      </div>
    );
  const all = total(counts);
  if (all === 0)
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
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{all}</span>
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
            key={artifact.number}
            environmentId={environmentId}
            artifact={artifact}
            {...dragArtifact(environmentId, artifact)}
            onOpen={(next) => openThreadArtifact(threadRef, next)}
          />
        ))}
        {artifacts.length < all && error === null ? (
          <ReadMore key={artifacts.length} onNear={readMore} />
        ) : null}
      </ScrollArea>
    </div>
  );
}

function ArtifactTab({
  surface,
  threadRef,
}: {
  readonly surface: MoorageSurface;
  readonly threadRef: ScopedThreadRef;
}) {
  const { environmentId, threadId } = threadRef;
  const { artifacts, counts, readMore } = useArtifactList(environmentId, {
    threadId,
    newest: true,
  });
  const number = Number(surface.key);
  if (!Number.isSafeInteger(number) || number < 1)
    return <p className="p-4 text-sm text-muted-foreground">This artifact is gone.</p>;
  return (
    <OpenArtifact
      key={number}
      environmentId={environmentId}
      number={number}
      list={artifacts}
      of={total(counts ?? [])}
      onMove={(next) => {
        if (artifacts.slice(-5).some((entry) => entry.number === next.number)) readMore();
        openThreadArtifact(
          threadRef,
          artifacts.find((entry) => entry.number === next.number) ?? next,
        );
      }}
      onClose={() => useRightPanelStore.getState().closeSurface(threadRef, surface.id)}
    />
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
    <ArtifactTab surface={surface} threadRef={threadRef} />
  );
}
