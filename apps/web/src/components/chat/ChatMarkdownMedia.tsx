import { mediaFileReference, mediaUrlReference } from "@t3tools/client-runtime/media-reference";
import type { AssetResource, EnvironmentId, SOURCE_CONTROL_MEDIA_ASSET } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { AudioLinesIcon, ImageIcon, TriangleAlertIcon, VideoIcon } from "lucide-react";
import {
  createContext,
  memo,
  use,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";

import { useAssetUrlRefresh, useAssetUrlState } from "../../assets/assetUrls";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { MediaActions, type MediaActionSource } from "../media/MediaActions";
import { MediaVideoPlayer } from "../media/MediaVideoPlayer";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { markdownImageGallery, markdownImageItems } from "./markdownImageGallery";

const CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME = "max-w-[min(100%,30rem)]";
const CHAT_MARKDOWN_MEDIA_BOUNDS_CLASS_NAME = cn(
  "max-h-[30rem]",
  CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME,
);
const CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME = "inline-block!";
const CHAT_MARKDOWN_MEDIA_CHIP_CLASS_NAME = cn(
  CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME,
  "rounded-md border border-border/40 bg-muted/40 px-2 py-1 text-xs text-muted-foreground",
);
const CHAT_MARKDOWN_MEDIA_FRAME_CLASS_NAME = "rounded-lg border border-border/40";
const CHAT_MARKDOWN_IMAGE_SIZE_CLASS_NAME = cn(
  "h-auto w-auto object-contain",
  CHAT_MARKDOWN_MEDIA_BOUNDS_CLASS_NAME,
);

export function markdownImageCopy(alt: string, src: string, title: string | undefined): string {
  const escapedAlt = alt.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
  const titleSuffix =
    title === undefined ? "" : ` "${title.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  return `![${escapedAlt}](${markdownDestination(src)}${titleSuffix})`;
}

// Raw HTML sources keep spaces and parentheses that a bare Markdown destination cannot hold.
function markdownDestination(src: string): string {
  if (!/[\s<>()]/.test(src)) return src;
  const escaped = src
    .replaceAll("\\", "\\\\")
    .replaceAll("<", "\\<")
    .replaceAll(">", "\\>")
    .replaceAll("\n", "%0A")
    .replaceAll("\r", "%0D");
  return `<${escaped}>`;
}

function parseImageDimension(value: string | number | undefined): number {
  return Number(typeof value === "string" ? value.trim().replace(/px$/i, "") : value);
}

/**
 * `maxHeightRem` folds a height cap into the width bound: `max-height` alone
 * would not feed back through `aspect-ratio` once `width` is definite, so a
 * tall image would keep a box wider than the picture it draws.
 */
export function authoredImageSizeStyle(
  width: string | number | undefined,
  height: string | number | undefined,
  maxHeightRem = 30,
): CSSProperties | undefined {
  const parsedWidth = parseImageDimension(width);
  const parsedHeight = parseImageDimension(height);
  const hasWidth = Number.isFinite(parsedWidth) && parsedWidth > 0;
  const hasHeight = Number.isFinite(parsedHeight) && parsedHeight > 0;
  if (hasWidth && hasHeight) {
    return {
      width: parsedWidth,
      height: "auto",
      aspectRatio: `${parsedWidth} / ${parsedHeight}`,
      maxWidth: `min(100%, 30rem, ${(maxHeightRem * parsedWidth) / parsedHeight}rem)`,
    };
  }
  if (hasWidth) return { maxWidth: `min(100%, 30rem, ${parsedWidth}px)` };
  if (hasHeight) return { maxHeight: `min(30rem, ${parsedHeight}px)` };
  return undefined;
}

/**
 * A loading or unavailable file has no dimensions, so its `aspect-video w-full`
 * frame would fill the row and `max-height` would squash it. Bound the width so
 * the frame stays 16:9 at the height cap.
 */
function unsizedImageFrameStyle(maxHeightRem: number): CSSProperties | undefined {
  if (maxHeightRem === 30) return undefined;
  return { maxWidth: `min(100%, 30rem, ${(maxHeightRem * 16) / 9}rem)` };
}

const CHAT_MARKDOWN_WORKSPACE_IMAGE_CLASS_NAME = cn(
  CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME,
  CHAT_MARKDOWN_MEDIA_FRAME_CLASS_NAME,
);
export const MarkdownLinkContext = createContext(false);
/** The thread's workspace mutation id, so a host image the agent rewrites gets a fresh URL. */
export const WorkspaceMutationIdContext = createContext<string | null | undefined>(undefined);

function expandableMarkdownImageProps(
  onImageExpand: ((preview: ExpandedImagePreview) => void) | undefined,
  alt: string,
  resolve: MessageResolver,
) {
  if (!onImageExpand) return {};
  const previewName = alt.trim();
  const expand = (event: ReactMouseEvent | ReactKeyboardEvent) => {
    if (event.currentTarget.closest("a")) return;
    event.preventDefault();
    event.stopPropagation();
    const item = markdownImageItems.get(event.currentTarget);
    if (item) onImageExpand(markdownImageGallery(event.currentTarget, item));
  };
  return {
    role: "button" as const,
    tabIndex: 0,
    "aria-label": previewName
      ? resolve(msg`Preview ${{ name: previewName }}`)
      : resolve(msg("Preview image")),
    onClick: expand,
    onKeyDown: (event: ReactKeyboardEvent) => {
      if (event.key === "Enter" || event.key === " ") expand(event);
    },
  };
}

function ChatMarkdownMediaUnavailableLabel(props: {
  readonly alt: string;
  readonly kind?: "image" | "video" | "audio" | undefined;
  readonly detail?: string | undefined;
}) {
  const gt = useGT();
  const label =
    props.kind === "audio"
      ? gt`Audio unavailable`
      : props.kind === "video"
        ? gt`Video unavailable`
        : gt`Image unavailable`;
  return (
    <span data-thread-find-ignore className="inline-flex items-center gap-1.5">
      <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      {[label, props.alt, props.detail].filter(Boolean).join(" · ")}
    </span>
  );
}

export function ChatMarkdownImageFallback(props: {
  readonly alt: string;
  readonly copyMarkdown?: string | undefined;
  readonly kind?: "image" | "video" | "audio";
  readonly actionsSource?: MediaActionSource | undefined;
  readonly detail?: string | undefined;
}) {
  const content = (
    <span data-markdown-copy={props.copyMarkdown} className={CHAT_MARKDOWN_MEDIA_CHIP_CLASS_NAME}>
      <ChatMarkdownMediaUnavailableLabel alt={props.alt} kind={props.kind} detail={props.detail} />
    </span>
  );
  return props.actionsSource ? (
    <MediaActions source={props.actionsSource}>{content}</MediaActions>
  ) : (
    content
  );
}

// Module-level because the timeline remounts rows as they scroll; per-instance state would ask
// again for media the user already loaded. Not persisted: a reload starts gated.
const approvedRemoteMedia = new Set<string>();

const REMOTE_MEDIA_ICON = {
  image: ImageIcon,
  video: VideoIcon,
  audio: AudioLinesIcon,
} as const;

const REMOTE_MEDIA_GATE_ATTRIBUTE = "data-remote-media-gate";

/**
 * A link that wraps an unloaded remote image loads it on the first activation instead of
 * navigating. Keyboard activation targets the anchor, so the chip's own click never sees it.
 * Returns true when it handled the event.
 */
export function loadGatedMediaInsideLink(event: ReactMouseEvent<HTMLElement>): boolean {
  const gate = event.currentTarget.querySelector<HTMLElement>(`[${REMOTE_MEDIA_GATE_ATTRIBUTE}]`);
  if (!gate) return false;
  event.preventDefault();
  event.stopPropagation();
  gate.click();
  return true;
}

/** Renders no request to `src` until the user clicks Load. Callers key it on `src`. */
export function ChatMarkdownRemoteMedia(props: {
  readonly src: string;
  readonly host: string;
  readonly kind: "image" | "video" | "audio";
  readonly alt: string;
  readonly copyMarkdown: string | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const [approved, setApproved] = useState(() => approvedRemoteMedia.has(props.src));
  const insideLink = use(MarkdownLinkContext);
  const focusAfterApproval = useRef(false);
  if (approved) {
    // The pressed Load button unmounts; without a target, focus would fall back to the page.
    return (
      <span
        tabIndex={-1}
        className="outline-none"
        ref={(element) => {
          if (!element || !focusAfterApproval.current) return;
          focusAfterApproval.current = false;
          element.focus({ preventScroll: true });
        }}
      >
        {props.children}
      </span>
    );
  }
  const Icon = REMOTE_MEDIA_ICON[props.kind];
  const host = props.host;
  const source =
    props.kind === "audio"
      ? gt("Audio from {host}", { host })
      : props.kind === "video"
        ? gt("Video from {host}", { host })
        : gt("Image from {host}", { host });
  const loadLabel =
    props.kind === "audio"
      ? gt("Load audio from {host}", { host })
      : props.kind === "video"
        ? gt("Load video from {host}", { host })
        : gt("Load image from {host}", { host });
  const load = gt("Load", { $context: "verb, fetches remote media into the chat" });
  const approve = (event: ReactMouseEvent) => {
    // The placeholder can sit inside a link that wraps the image.
    event.preventDefault();
    event.stopPropagation();
    focusAfterApproval.current = true;
    approvedRemoteMedia.add(props.src);
    setApproved(true);
  };
  return (
    <span
      data-markdown-copy={props.copyMarkdown}
      data-thread-find-ignore
      className={cn(CHAT_MARKDOWN_MEDIA_CHIP_CLASS_NAME, CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME)}
      // A button inside the link would be nested interactive content. The chip loads on click and
      // names the action for the link; the link's own handler loads it for a keyboard activation.
      {...(insideLink
        ? {
            onClick: approve,
            role: "group",
            "aria-label": loadLabel,
            [REMOTE_MEDIA_GATE_ATTRIBUTE]: "",
          }
        : {})}
    >
      <span className="inline-flex max-w-full items-center gap-1.5">
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <Tooltip>
          <TooltipTrigger render={<span className="min-w-0 truncate" />}>{source}</TooltipTrigger>
          <TooltipPopup className="break-all">{props.src}</TooltipPopup>
        </Tooltip>
        {props.alt ? <span className="min-w-0 truncate">{` · ${props.alt}`}</span> : null}
        {insideLink ? (
          <span
            aria-hidden
            className="shrink-0 rounded-md border border-border px-1.5 text-foreground"
          >
            {load}
          </span>
        ) : (
          <Button variant="outline" size="xs" aria-label={loadLabel} onClick={approve}>
            {load}
          </Button>
        )}
      </span>
    </span>
  );
}

const CHAT_MARKDOWN_IMAGE_FRAME_CLASS_NAME = cn(
  "aspect-video w-full overflow-hidden bg-muted/60",
  CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME,
  CHAT_MARKDOWN_MEDIA_FRAME_CLASS_NAME,
);

/**
 * Callers key this on the file's identity, not its URL: a re-signed URL for
 * the same file keeps the decoded image on screen while the new bytes arrive,
 * and a different file starts from the slot again.
 */
export function ChatMarkdownImage(props: {
  readonly src: string | null;
  readonly sourceFailed?: boolean | undefined;
  readonly unavailableDetail?: string | undefined;
  readonly alt: string;
  readonly copyMarkdown: string | undefined;
  readonly standalone: boolean;
  /** Set for a remote image the user chose to load: holds a chip, not a bare image, until it decodes. */
  readonly remoteHost?: string | undefined;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  /** The loading or unavailable frame's size, when it differs from the image's. */
  readonly frameStyle?: CSSProperties | undefined;
  readonly imageProps?:
    | Omit<ComponentProps<"img">, "src" | "alt" | "className" | "style">
    | undefined;
  readonly actionsSource: MediaActionSource;
  readonly originalUrl?: string | undefined;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = props.src ?? loadedSrc;
  const failed = props.sourceFailed === true || (src !== null && failedSrc === src);
  const awaitsDecode = props.standalone || props.remoteHost !== undefined;
  const settled = src !== null && !failed && (!awaitsDecode || loadedSrc !== null);
  // Cached images are complete before `onLoad` can fire.
  const markLoadedIfComplete = (image: HTMLImageElement | null) => {
    if (!image) return;
    if (image.complete && image.naturalWidth > 0) setLoadedSrc(image.currentSrc || image.src);
    markdownImageItems.set(image, {
      src,
      name: props.alt.trim() || "image",
      actionsSource: props.actionsSource,
      ...(props.originalUrl ? { originalUrl: props.originalUrl } : {}),
    });
  };
  const imageEvents = (loadingSrc: string) => ({
    onLoad: () => {
      setLoadedSrc(loadingSrc);
      setFailedSrc(null);
    },
    onError: () => {
      setFailedSrc(loadingSrc);
      setLoadedSrc(null);
    },
  });

  if (settled) {
    return (
      <MediaActions source={props.actionsSource}>
        <img
          {...props.imageProps}
          ref={markLoadedIfComplete}
          src={src}
          alt={props.alt}
          data-markdown-copy={props.copyMarkdown}
          decoding="async"
          loading="lazy"
          className={cn(
            CHAT_MARKDOWN_IMAGE_SIZE_CLASS_NAME,
            props.className,
            props.onImageExpand && "cursor-zoom-in",
          )}
          style={props.style}
          {...expandableMarkdownImageProps(props.onImageExpand, props.alt, m)}
          {...imageEvents(src)}
        />
      </MediaActions>
    );
  }
  if (!props.standalone) {
    return failed ? (
      <ChatMarkdownImageFallback
        alt={props.alt}
        copyMarkdown={props.copyMarkdown}
        actionsSource={props.actionsSource}
        detail={props.unavailableDetail}
      />
    ) : src !== null && props.remoteHost !== undefined ? (
      <span
        id={props.imageProps?.id}
        data-markdown-copy={props.copyMarkdown}
        data-thread-find-ignore
        role="status"
        className={cn(
          CHAT_MARKDOWN_MEDIA_CHIP_CLASS_NAME,
          CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME,
          "relative",
        )}
      >
        <span className="inline-flex max-w-full items-center gap-1.5">
          <ImageIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">
            {gt("Loading image from {host}", { host: props.remoteHost })}
          </span>
        </span>
        <img
          ref={markLoadedIfComplete}
          src={src}
          alt={props.alt}
          decoding="async"
          loading="lazy"
          draggable={false}
          className="invisible absolute inset-0 size-full"
          {...imageEvents(src)}
        />
      </span>
    ) : (
      <span
        id={props.imageProps?.id}
        data-markdown-copy={props.copyMarkdown}
        role="status"
        aria-label={gt`Loading image`}
        className={CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME}
      />
    );
  }
  return (
    <MediaActions source={props.actionsSource}>
      <span
        id={props.imageProps?.id}
        data-markdown-copy={props.copyMarkdown}
        className={cn(
          CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME,
          CHAT_MARKDOWN_IMAGE_FRAME_CLASS_NAME,
          "relative",
        )}
        style={props.frameStyle ?? props.style}
        {...(failed
          ? { role: "alert" as const }
          : { role: "status" as const, "aria-label": gt`Loading image` })}
      >
        {failed ? (
          <span className="flex size-full items-center justify-center p-2 text-center text-xs text-muted-foreground">
            <ChatMarkdownMediaUnavailableLabel alt={props.alt} detail={props.unavailableDetail} />
          </span>
        ) : (
          <>
            {props.remoteHost !== undefined ? (
              <span
                data-thread-find-ignore
                className="flex size-full items-center justify-center p-2 text-center text-xs text-muted-foreground"
              >
                <span className="inline-flex items-center gap-1.5">
                  <ImageIcon aria-hidden className="size-3.5 shrink-0" />
                  {gt("Loading image")}
                </span>
              </span>
            ) : null}
            {src !== null ? (
              <img
                ref={markLoadedIfComplete}
                src={src}
                alt={props.alt}
                decoding="async"
                loading="lazy"
                draggable={false}
                className="invisible absolute inset-0 size-full"
                {...imageEvents(src)}
              />
            ) : null}
          </>
        )}
      </span>
    </MediaActions>
  );
}

export function ChatMarkdownVideo(props: {
  readonly src: string | null;
  readonly alt: string;
  readonly copyMarkdown: string | undefined;
  readonly originalUrl?: string | undefined;
  readonly sourceFailed?: boolean | undefined;
  readonly unavailableDetail?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly mediaIdentity?: string | undefined;
  readonly actionsSource?: MediaActionSource | undefined;
  readonly onRetry?: (() => Promise<unknown>) | undefined;
}) {
  return (
    <MediaVideoPlayer
      key={props.mediaIdentity ?? props.copyMarkdown ?? props.src}
      src={props.src}
      sourceFailed={props.sourceFailed}
      unavailableDetail={props.unavailableDetail}
      label={props.alt}
      originalUrl={props.originalUrl}
      style={props.style}
      copyMarkdown={props.copyMarkdown}
      className={cn(
        CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME,
        CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME,
        "w-full",
      )}
      videoClassName={cn(
        CHAT_MARKDOWN_MEDIA_BOUNDS_CLASS_NAME,
        CHAT_MARKDOWN_MEDIA_FRAME_CLASS_NAME,
      )}
      onRetry={props.onRetry}
      actionsSource={props.actionsSource}
    />
  );
}

type ChatMarkdownAssetResource = Extract<
  AssetResource,
  {
    readonly _tag:
      | "attachment"
      | "workspace-file"
      | "draft-workspace-file"
      | "media-file"
      | typeof SOURCE_CONTROL_MEDIA_ASSET
      | "tool-output-image";
  }
>;

export function assetMediaActionsSource(input: {
  readonly environmentId: EnvironmentId;
  readonly resource: ChatMarkdownAssetResource;
  readonly kind: "image" | "video";
  readonly name: string;
  readonly src: string | null;
  readonly workspaceRoot?: string | undefined;
  readonly originalUrl?: string | undefined;
  readonly downloadable?: boolean | undefined;
  /** The file may not exist yet: keep only actions that do not read it. */
  readonly pending?: boolean | undefined;
}): MediaActionSource {
  const { environmentId, resource } = input;
  const path =
    resource._tag === "media-file" || resource._tag === "draft-workspace-file"
      ? resource.path
      : resource._tag === "workspace-file" && input.workspaceRoot
        ? `${input.workspaceRoot.replace(/[\\/]+$/, "")}/${resource.path}`
        : undefined;
  const reference = path
    ? mediaFileReference(path, input.workspaceRoot)
    : input.originalUrl
      ? mediaUrlReference(input.originalUrl)
      : undefined;
  const relativePath = reference?.kind === "file" ? reference.relativePath : undefined;
  return {
    kind: input.kind,
    name: input.name,
    src: input.src,
    ...(input.downloadable === false || input.pending
      ? {}
      : { asset: { environmentId, resource } }),
    ...(reference ? { reference } : {}),
    ...(relativePath &&
    !input.pending &&
    (resource._tag === "media-file" || resource._tag === "workspace-file")
      ? {
          onOpenFile: () =>
            useRightPanelStore
              .getState()
              .openFile({ environmentId, threadId: resource.threadId }, relativePath),
        }
      : {}),
  };
}

export const ChatMarkdownAssetImage = memo(function ChatMarkdownAssetImage(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: ChatMarkdownAssetResource;
  /** Hold the loading frame without asking for the file, which may not exist yet. */
  readonly pending?: boolean | undefined;
  readonly kind?: "image" | "video";
  readonly alt: string;
  readonly copyMarkdown?: string;
  readonly srcFragment?: string;
  readonly standalone?: boolean | undefined;
  readonly maxHeightRem?: number | undefined;
  readonly style?: CSSProperties | undefined;
  readonly className?: string | undefined;
  readonly imageProps?:
    | Omit<ComponentProps<"img">, "src" | "alt" | "className" | "style">
    | undefined;
  readonly originalUrl?: string | undefined;
  readonly framed?: boolean | undefined;
  readonly fallbackSrc?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly workspaceMutationId?: string | null | undefined;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
}) {
  const gt = useGT();
  const resource = props.resource;
  const threadWorkspaceMutationId = use(WorkspaceMutationIdContext);
  const workspaceMutationId = props.workspaceMutationId ?? threadWorkspaceMutationId;
  const assetUrl = useAssetUrlState(
    props.environmentId,
    props.pending ? null : resource,
    workspaceMutationId !== undefined &&
      props.kind !== "video" &&
      (resource._tag === "media-file" ||
        resource._tag === "workspace-file" ||
        resource._tag === "draft-workspace-file")
      ? workspaceMutationId
      : undefined,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  const fallbackSrc = assetUrl._tag === "Failure" ? props.fallbackSrc : undefined;
  const missingFileAccess =
    assetUrl._tag === "Failure" &&
    assetUrl.reason === "missing-file-access" &&
    fallbackSrc === undefined;
  const unavailableDetail = missingFileAccess
    ? gt`This connection cannot read host files. Pair again with a new link to view it.`
    : undefined;
  const src =
    assetUrl._tag === "Success"
      ? assetUrl.url + (props.srcFragment ?? "")
      : fallbackSrc === undefined
        ? null
        : fallbackSrc + (props.srcFragment ?? "");
  const knownSize = assetUrl._tag === "Success" ? assetUrl.imageDimensions : undefined;
  const maxHeightRem = props.maxHeightRem ?? 30;
  const unavailable = assetUrl._tag === "Failure" && fallbackSrc === undefined;
  const style =
    props.style ??
    (knownSize
      ? authoredImageSizeStyle(knownSize.width, knownSize.height, maxHeightRem)
      : maxHeightRem !== 30
        ? { maxHeight: `${maxHeightRem}rem` }
        : undefined);
  // Kept until the image decodes: an SVG's URL arrives without dimensions.
  const frameStyle = props.style ?? (knownSize ? style : unsizedImageFrameStyle(maxHeightRem));
  const actionsSource = assetMediaActionsSource({
    environmentId: props.environmentId,
    resource,
    kind: props.kind ?? "image",
    name: props.alt || (props.kind ?? "image"),
    src,
    workspaceRoot: props.workspaceRoot,
    originalUrl: props.originalUrl,
    downloadable: fallbackSrc === undefined,
    pending: props.pending,
  });

  if (props.kind === "video") {
    return (
      <ChatMarkdownVideo
        src={src}
        sourceFailed={unavailable}
        unavailableDetail={unavailableDetail}
        alt={props.alt}
        copyMarkdown={props.copyMarkdown}
        originalUrl={props.originalUrl}
        style={props.style}
        mediaIdentity={JSON.stringify([props.environmentId, props.resource, props.srcFragment])}
        // Re-signing cannot grant the file access this connection lacks.
        onRetry={missingFileAccess ? undefined : refreshAssetUrl}
        actionsSource={actionsSource}
      />
    );
  }

  return (
    <ChatMarkdownImage
      key={JSON.stringify([props.environmentId, props.resource, props.srcFragment])}
      src={src}
      sourceFailed={unavailable}
      unavailableDetail={unavailableDetail}
      alt={props.alt}
      copyMarkdown={props.copyMarkdown}
      standalone={props.standalone ?? true}
      className={cn(
        props.framed === false ? undefined : CHAT_MARKDOWN_WORKSPACE_IMAGE_CLASS_NAME,
        props.className,
      )}
      style={style}
      frameStyle={frameStyle}
      imageProps={props.imageProps}
      actionsSource={actionsSource}
      originalUrl={props.originalUrl}
      onImageExpand={props.onImageExpand}
    />
  );
});
