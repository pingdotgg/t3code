import { Suspense, use } from "react";

import { cn } from "~/lib/utils";
import { loadUrl } from "./files";
import { lookOf, type Artifact, type ArtifactFile } from "./sample";

// One small picture per example, made from the example itself.
const SMALL = import.meta.glob<string>("./files/thumbs/*.webp", {
  eager: true,
  query: "?url&no-inline",
  import: "default",
});

const LOOK = "object-cover object-top";

function KindTile({
  artifact,
  className,
}: {
  readonly artifact: Artifact;
  className?: string | undefined;
}) {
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

function KeptPicture({
  artifact,
  file,
  className,
}: {
  readonly artifact: Artifact;
  readonly file: ArtifactFile;
  readonly className?: string | undefined;
}) {
  const url = use(loadUrl(file));
  return url === null ? (
    <KindTile artifact={artifact} className={className} />
  ) : (
    <img alt="" src={url} className={cn(LOOK, className)} />
  );
}

/** The small picture of an artifact, in a row, a tile or a menu. */
export function Picture({
  artifact,
  className,
}: {
  readonly artifact: Artifact;
  readonly className?: string | undefined;
}) {
  const { file } = artifact;
  const small = SMALL[`./files/thumbs/${artifact.number}.webp`];
  const isPicture = artifact.kind === "picture" || artifact.kind === "snap";
  if (file && isPicture && (file.key !== undefined || small === undefined))
    return (
      <Suspense fallback={<span className={cn("bg-muted", className)} />}>
        <KeptPicture artifact={artifact} file={file} className={className} />
      </Suspense>
    );
  return small === undefined ? (
    <KindTile artifact={artifact} className={className} />
  ) : (
    <img alt="" loading="lazy" src={small} className={cn(LOOK, className)} />
  );
}
