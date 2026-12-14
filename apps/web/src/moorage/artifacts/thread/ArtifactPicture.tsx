import { useAssetUrlState } from "~/assets/assetUrls";
import { AttachmentImage } from "~/components/media/AttachmentImage";
import { cn } from "~/lib/utils";
import { KINDS, type Artifact } from "../sample";
import { Picture } from "../Scenes";
import { isPicture, type StoredFile, type ThreadArtifact } from "./threadArtifacts";

function FilePicture({
  file,
  icon,
  className,
}: {
  readonly file: StoredFile;
  readonly icon: React.ReactNode;
  readonly className?: string | undefined;
}) {
  const state = useAssetUrlState(file.environmentId, file.resource);
  if (state._tag !== "Success") return icon;
  return (
    <AttachmentImage
      alt=""
      loading="lazy"
      decoding="async"
      draggable={false}
      name={file.name}
      mimeType={file.mimeType}
      src={state.url}
      className={cn("object-cover object-top", className)}
    />
  );
}

/** The small picture of a thread's artifact; one that has no picture shows its kind. */
export function ArtifactPicture({
  artifact,
  className,
}: {
  readonly artifact: Artifact & Pick<ThreadArtifact, "stored">;
  readonly className?: string;
}) {
  const Icon = KINDS[artifact.kind].icon;
  if (artifact.stored === undefined)
    return <Picture artifact={artifact} {...(className ? { className } : {})} />;
  const icon = (
    <span
      className={cn("flex items-center justify-center bg-muted text-muted-foreground", className)}
    >
      <Icon aria-hidden className="size-[min(1.25rem,60%)]" />
    </span>
  );
  return isPicture(artifact) ? (
    <FilePicture file={artifact.stored} icon={icon} className={className} />
  ) : (
    icon
  );
}
