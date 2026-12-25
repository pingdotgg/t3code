import type { ArtifactSummary } from "@t3tools/contracts/artifacts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { artifactKind } from "@t3tools/shared/artifacts";
import { T, useMessages, Var } from "gt-react";

import { useAssetUrlState } from "~/assets/assetUrls";
import { RelativeTime } from "~/components/RelativeTime";
import { cn } from "~/lib/utils";

import { ARTIFACT_KIND_ICONS, ARTIFACT_KIND_LABELS } from "./artifactPresentation";
import { useOpenArtifactShare } from "./ArtifactShareButton";

/** One artifact in a list. */
export function ArtifactRow(props: {
  readonly environmentId: EnvironmentId;
  readonly artifact: ArtifactSummary;
  /** Where it was made, when the list mixes projects. */
  readonly place?: string | undefined;
  readonly selected?: boolean;
  readonly onOpen: () => void;
}) {
  const { artifact } = props;
  const messages = useMessages();
  const kind = artifactKind(artifact.latest);
  const isShared = useOpenArtifactShare(artifact) !== null;
  return (
    <button
      type="button"
      aria-current={props.selected ? "true" : undefined}
      onClick={props.onOpen}
      className={cn(
        "flex w-full cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        props.selected && "bg-accent",
      )}
    >
      <ArtifactThumbnail environmentId={props.environmentId} artifact={artifact} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium" dir="auto">
          {artifact.title}
        </span>
        <span className="truncate text-xs text-muted-foreground">
          {messages(ARTIFACT_KIND_LABELS[kind])}
          {artifact.latest.version > 1 ? (
            <>
              {" · "}
              <T context="an artifact's version number, kept short">
                v<Var>{artifact.latest.version}</Var>
              </T>
            </>
          ) : null}
          {isShared ? (
            <>
              {" · "}
              <T context="an artifact that has a working public link">Shared</T>
            </>
          ) : null}
          {props.place ? ` · ${props.place}` : null}
        </span>
      </span>
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
        <RelativeTime timestamp={artifact.updatedAt} />
      </span>
    </button>
  );
}

function ArtifactThumbnail(props: {
  readonly environmentId: EnvironmentId;
  readonly artifact: ArtifactSummary;
}) {
  const { latest } = props.artifact;
  const kind = artifactKind(latest);
  const url = useAssetUrlState(
    props.environmentId,
    kind === "image"
      ? {
          _tag: "attachment",
          attachmentId: latest.attachmentId,
          fileName: latest.fileName,
          mimeType: latest.mimeType,
          disposition: "inline",
        }
      : null,
  );
  const Icon = ARTIFACT_KIND_ICONS[kind];
  return (
    <span className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted text-muted-foreground">
      {kind === "image" && url._tag === "Success" ? (
        <img src={url.url} alt="" loading="lazy" className="size-full object-cover" />
      ) : (
        <Icon aria-hidden className="size-4.5" />
      )}
    </span>
  );
}
