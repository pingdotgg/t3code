import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { AttachmentImage } from "~/components/media/AttachmentImage";
import { observeIntersection } from "~/lib/observeIntersection";
import { cn } from "~/lib/utils";
import { isPicture, lookOf, type Artifact } from "./kinds";
import { usePictureUrl } from "./usePictureUrl";

interface PictureProps {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly className?: string | undefined;
}

function FilePicture({ environmentId, artifact, className }: PictureProps) {
  const { state, onError } = usePictureUrl(environmentId, artifact);
  if (state._tag === "Failure") return <KindTile artifact={artifact} className={className} />;
  if (state._tag === "Loading") return <span className={cn("block bg-muted", className)} />;
  return (
    <AttachmentImage
      alt=""
      loading="lazy"
      decoding="async"
      draggable={false}
      name={artifact.file?.name ?? ""}
      mimeType={artifact.file?.mimeType}
      src={state.url}
      onError={onError}
      className={cn("object-cover object-top", className)}
    />
  );
}

function KindTile({ artifact, className }: Omit<PictureProps, "environmentId">) {
  const Icon = lookOf(artifact).icon;
  return (
    <span
      className={cn(
        "flex items-center justify-center bg-muted text-muted-foreground",
        // A container, so the symbol grows with the space it has.
        "@container",
        className,
      )}
    >
      <Icon aria-hidden className="size-3.5 @min-[6rem]:size-8" />
    </span>
  );
}

/** The small picture of an artifact, in a row, a tile or a menu. Without one it shows its kind. */
export function ArtifactPicture(props: PictureProps) {
  // Each picture needs an address of its own from the server, so a long list asks only for what is near.
  const [near, setNear] = useState(false);
  const { artifact, className } = props;
  if (!isPicture(artifact)) return <KindTile artifact={artifact} className={className} />;
  return near ? (
    <FilePicture {...props} />
  ) : (
    <span
      ref={(element) =>
        element === null
          ? undefined
          : observeIntersection(element, (entry) => entry.isIntersecting && setNear(true), {
              rootMargin: "400px",
            })
      }
      className={cn("block bg-muted", className)}
    />
  );
}
