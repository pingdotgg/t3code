import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { use, useEffect, useRef, useState } from "react";

import { useAssetUrlRefresh, useAssetUrlState } from "~/assets/assetUrls";

import { WorkspaceMutationIdContext } from "../chat/ChatMarkdownMedia";

import { AudioPreview } from "./AudioPreview";

export function InlineAudioPreview(props: {
  readonly name: string;
  readonly environmentId?: EnvironmentId;
  readonly resource?: AssetResource;
  readonly src?: string;
  readonly copyMarkdown?: string;
  readonly onOpen?: () => void;
  readonly variant?: "chip" | "bubble";
  readonly workspaceMutationId?: string | null | undefined;
}) {
  const container = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const threadWorkspaceMutationId = use(WorkspaceMutationIdContext);
  const workspaceMutationId = props.workspaceMutationId ?? threadWorkspaceMutationId;
  const resource = props.resource;
  const workspaceFile =
    resource?._tag === "media-file" ||
    resource?._tag === "workspace-file" ||
    resource?._tag === "draft-workspace-file";
  const asset = useAssetUrlState(
    visible ? (props.environmentId ?? null) : null,
    visible ? (resource ?? null) : null,
    workspaceFile ? workspaceMutationId : undefined,
  );
  const refreshAssetUrl = useAssetUrlRefresh(
    visible ? (props.environmentId ?? null) : null,
    visible ? (resource ?? null) : null,
  );
  const fileRevision = asset._tag === "Success" ? asset.fileRevision : undefined;
  // A replaced file gets a new revision; it goes in the URL since two mints in the same
  // millisecond sign identical URLs.
  const src = !visible
    ? undefined
    : asset._tag !== "Success"
      ? props.src
      : fileRevision === undefined
        ? asset.url
        : `${asset.url}${asset.url.includes("?") ? "&" : "?"}file-revision=${encodeURIComponent(fileRevision)}`;
  const failed = asset._tag === "Failure" || (src !== undefined && failedSrc === src);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- IntersectionObserver defers loading the audio until the element scrolls into view
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <span ref={container} data-markdown-copy={props.copyMarkdown}>
      <AudioPreview
        compact
        variant={props.variant ?? "chip"}
        name={props.name}
        src={src ?? ""}
        revision={
          props.resource
            ? JSON.stringify([props.environmentId, props.resource, fileRevision ?? null])
            : (props.src ?? null)
        }
        failed={failed}
        onOpen={props.onOpen}
        onRetry={() => setFailedSrc(null)}
        onError={() => setFailedSrc(src ?? null)}
        // The file may be replaced outside any turn, so a stopped player re-checks it before a replay.
        onPause={workspaceFile ? () => void refreshAssetUrl().catch(() => undefined) : undefined}
      />
    </span>
  );
}
