import { useAtomValue } from "@effect/atom-react";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { mediaFileReference, mediaUrlReference } from "@t3tools/client-runtime/media-reference";
import { imageLoadRetryDelayMs } from "@t3tools/client-runtime/state/image-load-retry";
import type {
  AssetImageDimensions,
  AssetResource,
  SOURCE_CONTROL_MEDIA_ASSET,
} from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isWindowsAbsolutePath,
  normalizeProjectPathForComparison,
  resolveWorkspaceFilePath,
} from "@t3tools/shared/path";
import { msg, useGT, useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import {
  createContext,
  memo,
  use,
  useEffect,
  useEffectEvent,
  useState,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import {
  useAssetUrlRefresh,
  useAssetUrlState,
  useShownImageAssetUrlState,
} from "../../assets/assetUrls";
import { environmentCatalog } from "../../connection/catalog";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { DRIVE_COLON } from "@t3tools/shared/markdownClipboard";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { readProject, readThreadShell } from "../../state/entities";
import { cancelDetachedImage } from "../media/cancelDetachedImage";
import { MediaActions, type MediaActionSource } from "../media/MediaActions";
import { MediaVideoPlayer } from "../media/MediaVideoPlayer";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { markdownImageGallery, markdownImageItems } from "./markdownImageGallery";

const CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME = "max-w-[min(100%,30rem)]";
const CHAT_MARKDOWN_MEDIA_BOUNDS_CLASS_NAME = cn(
  "max-h-[30rem]",
  CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME,
);
const CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME = "inline-block!";
const CHAT_MARKDOWN_MEDIA_FRAME_CLASS_NAME = "rounded-lg border border-border/40";
const CHAT_MARKDOWN_IMAGE_SIZE_CLASS_NAME = cn(
  "h-auto w-auto object-contain",
  CHAT_MARKDOWN_MEDIA_BOUNDS_CLASS_NAME,
);

// A literal character reference would be decoded once the copy is pasted back.
const CHARACTER_REFERENCE = /&(?=#?[A-Za-z0-9]+;)/g;

export function markdownImageCopy(alt: string, src: string, title: string | undefined): string {
  const escapedAlt = alt
    .replaceAll("\\", "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replaceAll("<", "\\<")
    // Alt text is plain, so its emphasis, code and math marks were literal.
    .replace(/[*_`~$]/g, "\\$&")
    .replace(CHARACTER_REFERENCE, "\\&")
    // Escapes after a bare drive colon would paste back literally; `C\:` opts out of that.
    .replace(DRIVE_COLON, "$1$2\\:");
  const titleSuffix =
    title === undefined
      ? ""
      : ` "${title.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replace(CHARACTER_REFERENCE, "\\&")}"`;
  // A raw line break in alt or title would end the paragraph or start a new block once pasted back.
  return markdownImageSource(escapedAlt, src, titleSuffix).replace(
    /[\r\n]/g,
    (lineBreak) => `&#${lineBreak.charCodeAt(0)};`,
  );
}

/** Builds an image from alt that is already Markdown source, such as a link's label. */
export function markdownImageSource(altSource: string, src: string, titleSuffix = ""): string {
  // A title needs a destination before it, and an empty one is only written as `<>`.
  const destination = src === "" && titleSuffix ? "<>" : markdownDestination(src);
  return `![${altSource}](${destination}${titleSuffix})`;
}

// Raw HTML sources keep spaces and parentheses that a bare Markdown destination cannot hold.
export function markdownDestination(src: string): string {
  // Renderers keep escapes inside a drive path literally, so it keeps its backslashes as written.
  const windowsPath = isWindowsAbsolutePath(src);
  // A literal character reference would be decoded once the copy is pasted back, and `&amp;`
  // survives both `decodeString` and the drive-path rule that keeps `\&` a literal backslash.
  const referenced = src.replace(CHARACTER_REFERENCE, "&amp;");
  const escaped = windowsPath
    ? // `\>` inside `<...>` keeps the closer open, so angle brackets become character references.
      referenced.replaceAll("<", "&#60;").replaceAll(">", "&#62;")
    : referenced.replaceAll("\\", "\\\\").replaceAll("<", "\\<").replaceAll(">", "\\>");
  const destination = escaped.replaceAll("\n", "%0A").replaceAll("\r", "%0D");
  // A drive path ending in `\` would escape the closer; `&#92;` restores the same character.
  const closed =
    windowsPath && destination.endsWith("\\") ? `${destination.slice(0, -1)}&#92;` : destination;
  return /[\s<>()]/.test(src) ? `<${closed}>` : closed;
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
    <span
      data-markdown-copy={props.copyMarkdown}
      className={cn(
        CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME,
        "rounded-md border border-border/40 bg-muted/40 px-2 py-1 text-xs text-muted-foreground",
      )}
    >
      <ChatMarkdownMediaUnavailableLabel alt={props.alt} kind={props.kind} detail={props.detail} />
    </span>
  );
  return props.actionsSource ? (
    <MediaActions source={props.actionsSource}>{content}</MediaActions>
  ) : (
    content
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
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  /** The loading or unavailable frame's size, when it differs from the image's. */
  readonly frameStyle?: CSSProperties | undefined;
  readonly imageProps?:
    | Omit<ComponentProps<"img">, "src" | "alt" | "className" | "style">
    | undefined;
  readonly actionsSource: MediaActionSource;
  readonly originalUrl?: string | undefined;
  /** Runs before a failed image loads again, such as to sign its URL anew. */
  readonly onRetry?: (() => Promise<unknown>) | undefined;
  /** The connection the image loads over: a failure on an earlier one does not count. */
  readonly sessionGeneration?: number | undefined;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const { sessionGeneration } = props;
  const [failure, setFailure] = useState<{
    readonly sessionGeneration: number | undefined;
    readonly src: string | null;
    readonly failedLoads: number;
  }>({ sessionGeneration, src: null, failedLoads: 0 });
  if (failure.sessionGeneration !== sessionGeneration) {
    setFailure({ sessionGeneration, src: null, failedLoads: 0 });
  }
  const src = props.src ?? loadedSrc;
  const loadFailed = src !== null && failure.src === src;
  // An inline image without a source to sign again cannot load differently.
  const retryDelayMs =
    loadFailed && (props.onRetry !== undefined || !/^(?:data|blob):/i.test(src))
      ? imageLoadRetryDelayMs(failure.failedLoads)
      : null;
  const retrying = retryDelayMs !== null;
  const failed = props.sourceFailed === true || (loadFailed && !retrying);
  const settled = src !== null && !failed && !retrying && (!props.standalone || loadedSrc !== null);
  const beforeRetry = useEffectEvent(async () => {
    await props.onRetry?.().catch(() => undefined);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer requests the image again, and stops when the image unmounts
  useEffect(() => {
    if (retryDelayMs === null) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void beforeRetry().then(() => {
        // The URL can come back unchanged, so the failure is cleared rather than outdated by it.
        if (!cancelled) setFailure((current) => ({ ...current, src: null }));
      });
    }, retryDelayMs);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [retryDelayMs]);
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
    return cancelDetachedImage(image);
  };
  const imageEvents = (loadingSrc: string) => ({
    onLoad: () => {
      setLoadedSrc(loadingSrc);
      setFailure((current) =>
        current.failedLoads === 0 ? current : { ...current, src: null, failedLoads: 0 },
      );
    },
    onError: () => {
      setFailure((current) => ({
        ...current,
        src: loadingSrc,
        failedLoads: current.failedLoads + 1,
      }));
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
        ) : src !== null && !retrying ? (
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

export function threadPanelRoot(ref: ScopedThreadRef): string | undefined {
  const shell = readThreadShell(ref);
  if (!shell) return undefined;
  return (
    shell.worktreePath ??
    (shell.projectId
      ? readProject({ environmentId: ref.environmentId, projectId: shell.projectId })?.workspaceRoot
      : undefined)
  );
}

// The panel reads relative paths from its host thread's folder. A pull request body's `cwd` is
// the checkout of its repository, and a side chat's can be its own folder.
export function resolvePanelFilePath(
  threadRef: ScopedThreadRef,
  path: string,
  workspaceRoot: string | undefined,
): string {
  const panelRoot = threadPanelRoot(rightPanelHostRef(threadRef));
  return workspaceRoot &&
    panelRoot !== undefined &&
    normalizeProjectPathForComparison(workspaceRoot) !==
      normalizeProjectPathForComparison(panelRoot)
    ? resolveWorkspaceFilePath(path, workspaceRoot)
    : path;
}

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
          onOpenFile: () => {
            const target = { environmentId, threadId: resource.threadId };
            useRightPanelStore
              .getState()
              .openFile(
                target,
                resolvePanelFilePath(target, projectPanelPath(relativePath), input.workspaceRoot),
              );
          },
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
  /** The image's size known before its asset URL arrives, such as one its message recorded. */
  readonly knownSize?: AssetImageDimensions | undefined;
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
  const liveAssetUrl = useAssetUrlState(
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
  const shownAssetUrl = useShownImageAssetUrlState(props.environmentId, resource, liveAssetUrl);
  // Playback fetches from the URL, so a video follows the live state.
  const assetUrl = props.kind === "video" ? liveAssetUrl : shownAssetUrl;
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  const sessionGeneration = useAtomValue(
    environmentCatalog.sessionGenerationAtom(props.environmentId),
  );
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
  const knownSize =
    (assetUrl._tag === "Success" ? assetUrl.imageDimensions : undefined) ?? props.knownSize;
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
      onRetry={assetUrl._tag === "Success" ? refreshAssetUrl : undefined}
      sessionGeneration={sessionGeneration}
      onImageExpand={props.onImageExpand}
    />
  );
});
