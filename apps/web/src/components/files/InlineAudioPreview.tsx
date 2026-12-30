import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { use, useEffect, useRef, useState } from "react";

import { useAssetUrlState } from "~/assets/assetUrls";

import { WorkspaceMutationIdContext } from "../chat/ChatMarkdownMedia";
import { OpenMediaLink } from "../media/OpenMediaLink";

import { AudioPreview } from "./AudioPreview";
import { useVoiceSource } from "./voiceWaveform";

export function InlineAudioPreview(props: {
  readonly name: string;
  readonly environmentId?: EnvironmentId | undefined;
  readonly resource?: AssetResource | undefined;
  readonly voiceDuration?: number | null;
  readonly file?: File | null;
  readonly onRemove?: (() => void) | undefined;
  readonly src?: string;
  /** The web address the audio was written with, which may be a page about it. */
  readonly originalUrl?: string | undefined;
  readonly copyMarkdown?: string;
  readonly onOpen?: (() => void) | undefined;
  readonly variant?: "chip" | "bubble";
  readonly workspaceMutationId?: string | null | undefined;
}) {
  const container = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const threadWorkspaceMutationId = use(WorkspaceMutationIdContext);
  const workspaceMutationId = props.workspaceMutationId ?? threadWorkspaceMutationId;
  const resource = props.resource;
  const asset = useAssetUrlState(
    visible ? (props.environmentId ?? null) : null,
    visible ? (resource ?? null) : null,
    // Its own revision, so opening the file preview still re-mints and the chip sees a file
    // replaced outside a turn.
    workspaceMutationId !== undefined &&
      (resource?._tag === "media-file" ||
        resource?._tag === "workspace-file" ||
        resource?._tag === "draft-workspace-file")
      ? JSON.stringify(["inline-audio", workspaceMutationId])
      : undefined,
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
  const source = useVoiceSource(props.name, props.voiceDuration, props.file, src);
  const failed = asset._tag === "Failure" || (source.url !== undefined && failedSrc === source.url);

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
    <span
      ref={container}
      data-markdown-copy={props.copyMarkdown}
      className={props.voiceDuration ? "inline-flex max-w-full" : undefined}
    >
      <AudioPreview
        compact
        voice={
          props.voiceDuration
            ? { duration: props.voiceDuration, peaks: source.peaks, remove: props.onRemove }
            : undefined
        }
        variant={props.variant ?? "chip"}
        name={props.name}
        src={source.url ?? ""}
        revision={
          props.resource
            ? JSON.stringify([props.environmentId, props.resource, fileRevision ?? null])
            : (props.src ?? null)
        }
        failed={failed}
        onOpen={props.onOpen}
        onRetry={() => setFailedSrc(null)}
        onError={() => setFailedSrc(source.url ?? null)}
      />
      {failed && props.originalUrl ? (
        <span className="ms-1.5">
          <OpenMediaLink originalUrl={props.originalUrl} />
        </span>
      ) : null}
    </span>
  );
}
