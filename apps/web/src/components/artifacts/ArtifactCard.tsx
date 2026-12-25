import { ArtifactId } from "@t3tools/contracts/artifacts";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { artifactKind, type ArtifactReference } from "@t3tools/shared/artifacts";
import { T, useMessages, Var } from "gt-react";

import { openArtifact } from "./artifactPanel";
import { ARTIFACT_KIND_ICONS, ARTIFACT_KIND_LABELS } from "./artifactPresentation";

/** Where a thread published an artifact. Opens it beside the chat. */
export function ArtifactCard(props: {
  readonly artifact: ArtifactReference;
  /** Null where the reader has no panel to open it in, such as a guest's page. */
  readonly threadRef: ScopedThreadRef | null;
}) {
  const { artifact, threadRef } = props;
  const messages = useMessages();
  const kind = artifactKind(artifact);
  const Icon = ARTIFACT_KIND_ICONS[kind];
  return (
    <button
      type="button"
      disabled={threadRef === null}
      onClick={() =>
        threadRef === null
          ? undefined
          : openArtifact(threadRef, ArtifactId.make(artifact.artifactId))
      }
      className="flex w-full max-w-md items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-left outline-none transition-colors enabled:cursor-pointer enabled:hover:border-foreground/25 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <Icon aria-hidden className="size-4.5" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium" dir="auto">
          {artifact.title}
        </span>
        <span className="truncate text-xs text-muted-foreground">
          <T context="an artifact's kind and version, such as Document · Version 2">
            <Var>{messages(ARTIFACT_KIND_LABELS[kind])}</Var> · Version{" "}
            <Var>{artifact.version}</Var>
          </T>
        </span>
      </span>
    </button>
  );
}
