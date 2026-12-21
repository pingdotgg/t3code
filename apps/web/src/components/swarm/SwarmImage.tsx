import { resolveMediaSource } from "@t3tools/client-runtime/media-source";
import type { EnvironmentId, SwarmDetails } from "@t3tools/contracts";
import { useState } from "react";

import { useProject, useThreadWorkspace } from "~/state/entities";
import { ChatMarkdownAssetImage, ChatMarkdownImage } from "../chat/ChatMarkdownMedia";
import { ExpandedImageDialog } from "../chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { resolveProtocolRelativeMediaUrl } from "../media/mediaContent";

export function SwarmImage({
  environmentId,
  details,
  author,
  image,
}: {
  environmentId: EnvironmentId;
  details: SwarmDetails;
  author: string;
  image: string;
}) {
  const peer = details.peers.find((p) => p.name === author);
  const owner = peer ?? { environmentId, threadId: details.swarm.coordinatorThreadId };
  const workspace = useThreadWorkspace(owner);
  const projectId =
    workspace?.projectId ??
    (owner.environmentId === environmentId ? details.swarm.projectId : null);
  const project = useProject(projectId ? { environmentId: owner.environmentId, projectId } : null);
  const workspaceRoot = peer?.worktreePath ?? workspace?.worktreePath ?? project?.workspaceRoot;
  const media = resolveMediaSource(image, {
    threadId: owner.threadId,
    workspaceRoot,
    imageEmbed: true,
  });
  const [preview, setPreview] = useState<ExpandedImagePreview | null>(null);
  if (!media || media.access === "unavailable")
    return <span className="wrap-anywhere">{image}</span>;
  const props = {
    alt: media.name,
    standalone: false,
    onImageExpand: setPreview,
    className: "h-24 max-w-52 object-contain",
  };
  const src = media.access === "direct" ? resolveProtocolRelativeMediaUrl(media.uri) : null;
  return (
    <div className="flex shrink-0 items-center">
      {media.access === "environment" ? (
        <ChatMarkdownAssetImage
          {...props}
          environmentId={owner.environmentId}
          resource={media.resource}
          srcFragment={media.srcFragment}
          workspaceRoot={workspaceRoot}
          framed={false}
        />
      ) : (
        <ChatMarkdownImage
          {...props}
          src={src}
          copyMarkdown={undefined}
          actionsSource={{ kind: "image", name: media.name, src }}
        />
      )}
      {preview && <ExpandedImageDialog preview={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}
