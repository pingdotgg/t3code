import { markdownImageSourceFragment } from "@t3tools/client-runtime/markdown-images";
import {
  mediaFileReference,
  mediaReferenceFileName,
  mediaUrlReference,
} from "@t3tools/client-runtime/media-reference";
import type { OrchestrationV2MessageMediaSizes } from "@t3tools/contracts/orchestrationV2";
import { DRIVE_COLON } from "@t3tools/shared/markdownClipboard";
import {
  classifyMarkdownImageSource,
  markdownImageSizeKey,
  safeDecodeURIComponent,
} from "@t3tools/shared/markdownLinks";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { createElement, TriangleAlert } from "lucide";

import type { LightboxItem } from "../../ui/ImageLightbox.ts";
import { authoredMediaSize } from "./mediaSize.ts";

// apps/web ChatMarkdownMedia: web images load as written; a host path loads only through an asset
// URL the environment mints, never from the app's own origin.

export interface ImageRequest {
  readonly path: string;
  readonly hostOnly: boolean;
}

/** Why a host file got no URL: apps/web's AssetUrlState failure `reason`, "" for any other. */
export const MintFailure = Schema.Literals(["", "missing-file-access"]);

/** A host file's minted URL, or null with why minting failed. */
export const MintedMedia = Schema.Struct({
  url: Schema.NullOr(Schema.String),
  reason: Schema.optional(Schema.Literal("missing-file-access")),
  /** The image's size, when the server read it with the mint. */
  width: Schema.optional(Schema.Number),
  height: Schema.optional(Schema.Number),
  /** The file's revision and the URL's expiry, so an unchanged file keeps its URL on a re-mint. */
  fileRevision: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.Number),
});
export type MintedMedia = typeof MintedMedia.Type;

/** apps/web ChatMarkdownAssetImage's unavailableDetail, for a connection without file access. */
export const missingFileAccessDetail = (resolve: M) =>
  resolve(msg("This connection cannot read host files. Pair again with a new link to view it."));

const IMAGE_CLASS =
  "inline-block h-auto w-auto max-h-[30rem] max-w-[min(100%,30rem)] object-contain cursor-zoom-in";
// apps/web's framed host image (CHAT_MARKDOWN_WORKSPACE_IMAGE_CLASS_NAME).
const HOST_IMAGE_CLASS = `${IMAGE_CLASS} rounded-lg border border-border/40`;
// apps/web ChatMarkdownImage's frame (CHAT_MARKDOWN_IMAGE_FRAME_CLASS_NAME): a standalone image's
// 16:9 slot while its URL is minted and it decodes, and where it says it is unavailable.
const FRAME_CLASS =
  "inline-block! aspect-video w-full overflow-hidden bg-muted/60 max-w-[min(100%,30rem)] rounded-lg border border-border/40 relative";
// apps/web's inline image while its URL is minted: an empty status, no slot.
const INLINE_PENDING_CLASS = "inline-block!";
const HIDDEN_LOADING_CLASS = "invisible absolute inset-0 size-full";
const WAITING_ATTR = "data-t3-image-waiting";

const PATH_ATTR = "data-t3-image-path";

/** The web component `components/media/MarkdownVideo.ts` publishes: apps/web's MediaVideoPlayer. */
export const MARKDOWN_VIDEO_TAG = "t3-markdown-video";
const VIDEO_PATH_ATTR = "data-t3-video-path";
const VIDEO_SELECTOR = `${MARKDOWN_VIDEO_TAG}[${VIDEO_PATH_ATTR}]`;

/** The web component `components/media/MarkdownAudio.ts` publishes: apps/web's InlineAudioPreview. */
export const MARKDOWN_AUDIO_TAG = "t3-markdown-audio";
const AUDIO_PATH_ATTR = "data-t3-audio-path";
const AUDIO_SELECTOR = `${MARKDOWN_AUDIO_TAG}[${AUDIO_PATH_ATTR}]`;

// A literal character reference would be decoded once the copy is pasted back.
const CHARACTER_REFERENCE = /&(?=#?[A-Za-z0-9]+;)/g;

/** apps/web markdownImageCopy: an image as Markdown that pastes back as the same image. */
export function markdownImageCopy(alt: string, src: string, title: string | null): string {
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
    title === null
      ? ""
      : ` "${title.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replace(CHARACTER_REFERENCE, "\\&")}"`;
  // A raw line break in alt or title would end the paragraph or start a new block once pasted back.
  return markdownImageSource(escapedAlt, src, titleSuffix).replace(
    /[\r\n]/g,
    (lineBreak) => `&#${lineBreak.charCodeAt(0)};`,
  );
}

/** apps/web markdownImageSource: an image from alt that is already Markdown source. */
export function markdownImageSource(altSource: string, src: string, titleSuffix = ""): string {
  // A title needs a destination before it, and an empty one is only written as `<>`.
  const destination = src === "" && titleSuffix ? "<>" : markdownDestination(src);
  return `![${altSource}](${destination}${titleSuffix})`;
}

/** apps/web markdownDestination: a link or image destination that parses back to `src`. */
export function markdownDestination(src: string): string {
  // Renderers keep escapes inside a drive path literally, so it keeps its backslashes as written.
  const windowsPath = isWindowsAbsolutePath(src);
  // `&amp;` survives both decoding and the drive-path rule that keeps `\&` a literal backslash.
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

/** A protocol-relative URL takes the page's protocol, as apps/web's mediaContent does. */
const protocolRelative = (src: string) =>
  src.startsWith("//")
    ? `${typeof window !== "undefined" && window.location.protocol === "http:" ? "http:" : "https:"}${src}`
    : src;

const copyOf = (img: HTMLImageElement, alt: string) =>
  markdownImageCopy(alt, img.getAttribute("src") ?? "", img.getAttribute("title"));

function videoElement(img: HTMLImageElement, alt: string, locale: string): HTMLElement {
  const video = document.createElement(MARKDOWN_VIDEO_TAG);
  // The player's own box lays out; the element only carries the copy source.
  video.className = "contents";
  video.setAttribute("label", alt);
  video.setAttribute("locale", locale);
  video.setAttribute("data-markdown-copy", copyOf(img, alt));
  // apps/web sizes the player from the `<img width height>` it was written as.
  for (const name of ["width", "height"]) {
    const value = img.getAttribute(name);
    if (value !== null) video.setAttribute(name, value);
  }
  return video;
}

type FallbackKind = "image" | "video" | "audio";

/** apps/web ChatMarkdownMediaUnavailableLabel: "⚠ Image unavailable · alt · detail". */
function unavailableLabel(
  alt: string,
  resolve: M,
  kind: FallbackKind,
  detail: string | undefined,
): HTMLSpanElement {
  const label = document.createElement("span");
  label.className = "inline-flex items-center gap-1.5";
  label.setAttribute("data-thread-find-ignore", "");
  const icon = createElement(TriangleAlert, { "aria-hidden": "true" });
  icon.setAttribute("class", "size-3.5 shrink-0");
  label.append(
    icon,
    [
      kind === "audio"
        ? resolve(msg("Audio unavailable"))
        : kind === "video"
          ? resolve(msg("Video unavailable"))
          : resolve(msg("Image unavailable")),
      alt,
      detail,
    ]
      .filter(Boolean)
      .join(" · "),
  );
  return label;
}

/** apps/web ChatMarkdownImageFallback: an inline image, video or audio that is unavailable. */
function imageFallback(
  alt: string,
  resolve: M,
  kind: FallbackKind = "image",
  detail?: string,
  copyMarkdown?: string,
): HTMLSpanElement {
  const span = document.createElement("span");
  span.className =
    "inline-block! rounded-md border border-border/40 bg-muted/40 px-2 py-1 text-xs text-muted-foreground";
  if (copyMarkdown !== undefined) span.setAttribute("data-markdown-copy", copyMarkdown);
  span.append(unavailableLabel(alt, resolve, kind, detail));
  return span;
}

/** apps/web ChatMarkdownImage's failed standalone frame: the label centred in the 16:9 slot. */
function failFrame(frame: HTMLElement, alt: string, resolve: M, detail?: string) {
  frame.setAttribute("role", "alert");
  frame.removeAttribute("aria-label");
  const center = document.createElement("span");
  center.className =
    "flex size-full items-center justify-center p-2 text-center text-xs text-muted-foreground";
  center.append(unavailableLabel(alt, resolve, "image", detail));
  frame.replaceChildren(center);
}

/** The frame (standalone) or empty status (inline) an image waits in; the image stays inside. */
function waitInFrame(img: HTMLImageElement, resolve: M, standalone: boolean): HTMLSpanElement {
  const frame = document.createElement("span");
  frame.className = standalone ? FRAME_CLASS : INLINE_PENDING_CLASS;
  frame.setAttribute(WAITING_ATTR, "");
  frame.setAttribute("role", "status");
  frame.setAttribute("aria-label", resolve(msg("Loading image")));
  const copy = img.dataset.markdownCopy;
  // The frame copies as the image until the image takes its place.
  if (copy !== undefined) frame.dataset.markdownCopy = copy;
  img.removeAttribute("data-markdown-copy");
  if (standalone) frame.style.cssText = img.style.cssText;
  img.className = HIDDEN_LOADING_CLASS;
  img.hidden = !standalone;
  img.replaceWith(frame);
  frame.append(img);
  return frame;
}

const waitingFrameOf = (img: HTMLImageElement) =>
  img.parentElement?.hasAttribute(WAITING_ATTR) === true ? img.parentElement : null;

/**
 * apps/web drops an image's own `style`, `width` and `height` and sizes it from the last two
 * (authoredImageSizeStyle); a host image's loading frame takes the same size, so nothing jumps.
 */
function applyAuthoredSize(img: HTMLImageElement) {
  const size = authoredMediaSize(img.getAttribute("width"), img.getAttribute("height"));
  img.removeAttribute("style");
  img.removeAttribute("width");
  img.removeAttribute("height");
  if (size === null) return;
  Object.assign(img.style, size);
  img.dataset.t3AuthoredSize = "";
}

// apps/web markStandaloneImages (packages/shared markdownHast): an image alone in its block, or a
// raw-HTML image block with nothing inline on its line, holds a loading frame.
const STANDALONE_IMAGE_BLOCKS = new Set([
  "P",
  "DIV",
  "LI",
  "TD",
  "TH",
  "FIGURE",
  "CENTER",
  "BLOCKQUOTE",
]);
const BLOCK_ELEMENTS = new Set([
  ...STANDALONE_IMAGE_BLOCKS,
  ...[
    "address",
    "article",
    "aside",
    "dd",
    "details",
    "dialog",
    "dl",
    "dt",
    "figcaption",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "main",
    "nav",
    "ol",
    "pre",
    "section",
    "summary",
    "table",
    "ul",
  ].map((tag) => tag.toUpperCase()),
]);

const meaningfulChildren = (node: Node): Array<ChildNode> =>
  Array.from(node.childNodes).filter(
    (child) => !(child.nodeType === Node.TEXT_NODE && (child.textContent ?? "").trim() === ""),
  );

function soleImage(node: Node): HTMLImageElement | undefined {
  const children = meaningfulChildren(node);
  if (children.length !== 1) return undefined;
  const only = children[0];
  if (!(only instanceof Element)) return undefined;
  if (only instanceof HTMLImageElement) return only;
  return ["A", "STRONG", "EM", "PICTURE"].includes(only.tagName) ? soleImage(only) : undefined;
}

const isBlockOrEdge = (node: ChildNode | undefined) =>
  node === undefined || (node instanceof Element && BLOCK_ELEMENTS.has(node.tagName));

function markStandaloneImages(root: ParentNode) {
  const children = meaningfulChildren(root).filter((child) => child.nodeType !== Node.COMMENT_NODE);
  children.forEach((child, index) => {
    if (isBlockOrEdge(child)) return;
    const image =
      child instanceof HTMLImageElement
        ? child
        : child instanceof Element && ["A", "STRONG", "EM", "PICTURE"].includes(child.tagName)
          ? soleImage(child)
          : undefined;
    if (image && isBlockOrEdge(children[index - 1]) && isBlockOrEdge(children[index + 1])) {
      image.dataset.t3Standalone = "";
    }
  });
  for (const block of root.querySelectorAll(
    [...STANDALONE_IMAGE_BLOCKS].map((tag) => tag.toLowerCase()).join(","),
  )) {
    const image = soleImage(block);
    if (image) image.dataset.t3Standalone = "";
  }
}

/**
 * apps/web ChatMarkdownImage: a standalone image waits, hidden, in a 16:9 frame (or its known
 * size) until it decodes, then takes the frame's place; one that fails says so in the frame. An
 * inline image shows at once and becomes the unavailable chip if it fails.
 */
function showWhenDecoded(img: HTMLImageElement, className: string, resolve: M) {
  const alt = img.alt;
  const standalone = img.dataset.t3Standalone !== undefined;
  const waiting = waitingFrameOf(img);
  const copy = waiting?.dataset.markdownCopy ?? img.dataset.markdownCopy;
  const reveal = () => {
    img.className = className;
    img.hidden = false;
    if (copy !== undefined) img.dataset.markdownCopy = copy;
    makeExpandable(img, resolve);
  };
  if (!standalone) {
    if (waiting !== null) waiting.replaceWith(img);
    reveal();
    img.addEventListener(
      "error",
      () => img.replaceWith(imageFallback(alt, resolve, "image", undefined, copy)),
      { once: true },
    );
    return;
  }
  const frame = waiting ?? waitInFrame(img, resolve, true);
  // A host image's frame takes the size its URL brought.
  frame.style.cssText = img.style.cssText;
  img.addEventListener(
    "load",
    () => {
      reveal();
      frame.replaceWith(img);
    },
    { once: true },
  );
  img.addEventListener("error", () => failFrame(frame, alt, resolve), { once: true });
}

/** apps/web ChatMarkdown's audio: a file of the thread plays from its minted URL, opens in Files. */
function audioElement(
  img: HTMLImageElement,
  raw: string,
  alt: string,
  filePath: string | null,
  locale: string,
  canOpenFiles: boolean,
): HTMLElement {
  const audio = document.createElement(MARKDOWN_AUDIO_TAG);
  const segment = (filePath ?? raw.split(/[?#]/, 1)[0] ?? "").split(/[\\/]/).at(-1);
  const name =
    (segment && filePath === null ? safeDecodeURIComponent(segment) : segment) || alt || "Audio";
  audio.setAttribute("name", name);
  audio.setAttribute("locale", locale);
  audio.setAttribute("data-markdown-copy", copyOf(img, alt));
  if (filePath !== null) {
    audio.setAttribute(AUDIO_PATH_ATTR, filePath);
    if (canOpenFiles) audio.setAttribute("openable", "true");
  }
  return audio;
}

function makeExpandable(img: HTMLImageElement, resolve: M) {
  if (img.closest("a") !== null) return;
  const name = img.alt.trim();
  img.dataset.t3Image = "";
  img.setAttribute("role", "button");
  img.tabIndex = 0;
  img.setAttribute(
    "aria-label",
    name ? resolve(msg`Preview ${{ name }}`) : resolve(msg("Preview image")),
  );
}

/** A workspace file that is no image, video or audio becomes a link the file chips pick up. */
function fileLinkOfImage(img: HTMLImageElement, cwd: string | undefined): boolean {
  const raw = img.getAttribute("src");
  const source = classifyMarkdownImageSource(raw, cwd);
  if (raw === null || source._tag !== "WorkspaceFile") return false;
  const kind = mediaKindFromPath(raw);
  if (kind === "audio" || kind === "video" || mediaKindFromPath(source.path) === "image") {
    return false;
  }
  const alt = img.getAttribute("alt") ?? "";
  // A file chip is a link, and a link inside a link is invalid HTML: its alt or name shows.
  if (img.closest("a") !== null) {
    const span = document.createElement("span");
    span.dataset.markdownCopy = `![${alt}](${raw})`;
    span.textContent = alt || (source.path.split(/[\\/]/).findLast(Boolean) ?? raw);
    img.replaceWith(span);
    return true;
  }
  const anchor = document.createElement("a");
  anchor.setAttribute("href", raw);
  // An image's alt is no link label: apps/web draws a file image as a chip.
  anchor.dataset.fileImage = "";
  anchor.textContent = alt || raw;
  img.replaceWith(anchor);
  return true;
}

/** apps/web's ChunkedMarkdown find: an off-screen piece counts the chips its images draw as. */
export function fileLinkImages(root: ParentNode, cwd: string | undefined): void {
  for (const img of root.querySelectorAll<HTMLImageElement>("img")) {
    if (img.closest("pre") === null) fileLinkOfImage(img, cwd);
  }
}

/**
 * Runs on the inert template before it is attached, so a host path never loads from the app's
 * origin. Videos become apps/web's player and audio its chip; other non-image files become links
 * the file chips pick up; a host image or video waits for its URL, and host audio asks for its
 * URL once it scrolls into view.
 */
export function prepareImages(
  root: ParentNode,
  cwd: string | undefined,
  canResolve: boolean,
  resolve: M,
  locale: string,
  canOpenFiles = false,
  mediaSizes?: OrchestrationV2MessageMediaSizes,
  attachedImages?: Readonly<Record<string, string>>,
): void {
  markStandaloneImages(root);
  for (const img of root.querySelectorAll<HTMLImageElement>("img")) {
    // A context chip's thumbnail is a minted URL its owner drew, not markdown.
    if (img.closest("pre") !== null || img.dataset.contextChipThumbnail !== undefined) continue;
    const raw = img.getAttribute("src");
    const alt = img.getAttribute("alt") ?? "";
    if (raw?.startsWith("attachment:")) {
      const written = raw.slice("attachment:".length);
      const name =
        attachedImages && Object.hasOwn(attachedImages, written)
          ? written
          : safeDecodeURIComponent(written);
      const attached =
        attachedImages && Object.hasOwn(attachedImages, name) ? attachedImages[name] : undefined;
      if (attached === undefined) {
        // Only the Markdown's own file holds its pictures; a missing one reads as its alt text.
        img.replaceWith(
          attachedImages === undefined
            ? imageFallback(alt, resolve, "image", undefined, copyOf(img, alt))
            : document.createTextNode(alt),
        );
        continue;
      }
      img.dataset.markdownCopy ??= copyOf(img, alt);
      img.src = attached;
      applyAuthoredSize(img);
      img.decoding = "async";
      showWhenDecoded(img, IMAGE_CLASS, resolve);
      continue;
    }
    const source = classifyMarkdownImageSource(raw, cwd);
    const kind = raw === null ? null : mediaKindFromPath(raw);
    if (raw !== null && kind === "audio") {
      const filePath = source._tag === "WorkspaceFile" ? source.path : null;
      if (source._tag !== "Direct" && !(filePath !== null && canResolve)) {
        img.replaceWith(imageFallback(alt, resolve, "audio", undefined, copyOf(img, alt)));
        continue;
      }
      const audio = audioElement(img, raw, alt, filePath, locale, canOpenFiles);
      if (source._tag === "Direct") audio.setAttribute("src", protocolRelative(source.uri));
      img.replaceWith(audio);
      continue;
    }
    if (raw !== null && kind === "video") {
      if (source._tag === "Direct") {
        const video = videoElement(img, alt, locale);
        video.setAttribute("src", protocolRelative(source.uri));
        video.setAttribute("original-url", source.uri);
        img.replaceWith(video);
        continue;
      }
      if (source._tag === "WorkspaceFile" && canResolve) {
        const video = videoElement(img, alt, locale);
        video.setAttribute(VIDEO_PATH_ATTR, source.path);
        video.dataset.t3VideoFragment = markdownImageSourceFragment(raw);
        if (source.relative) video.dataset.t3ImageHostOnly = "";
        img.replaceWith(video);
        continue;
      }
      img.replaceWith(imageFallback(alt, resolve, "video", undefined, copyOf(img, alt)));
      continue;
    }
    if (source._tag === "Direct") {
      applyAuthoredSize(img);
      img.loading = "lazy";
      img.decoding = "async";
      img.dataset.markdownCopy ??= copyOf(img, alt);
      showWhenDecoded(img, IMAGE_CLASS, resolve);
      continue;
    }
    if (fileLinkOfImage(img, cwd)) continue;
    if (source._tag === "WorkspaceFile" && canResolve) {
      applyAuthoredSize(img);
      // apps/web knownSize: the size the message recorded sizes the frame before the URL arrives.
      const known = raw === null ? undefined : mediaSizes?.[markdownImageSizeKey(raw)];
      if (known !== undefined && img.dataset.t3AuthoredSize === undefined) {
        const size = authoredMediaSize(String(known.width), String(known.height));
        if (size !== null) Object.assign(img.style, size);
      }
      img.dataset.markdownCopy = copyOf(img, alt);
      img.removeAttribute("src");
      img.setAttribute(PATH_ATTR, source.path);
      if (source.relative) img.dataset.t3ImageHostOnly = "";
      waitInFrame(img, resolve, img.dataset.t3Standalone !== undefined);
      continue;
    }
    img.replaceWith(imageFallback(alt, resolve, "image", undefined, copyOf(img, alt)));
  }
}

const detailOf = (media: MintedMedia | undefined, resolve: M) =>
  media?.reason === "missing-file-access" ? missingFileAccessDetail(resolve) : undefined;

/** Writes only changes: every write re-renders the element's player. */
const setAttribute = (element: Element, name: string, value: string) => {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
};

/**
 * apps/web InlineAudioPreview: a replaced file gets a new revision, which goes in the URL since
 * two mints in the same millisecond sign identical URLs and the chip would not reload.
 */
export const audioSrc = (media: MintedMedia) =>
  media.url === null
    ? ""
    : media.fileRevision === undefined
      ? media.url
      : `${media.url}${media.url.includes("?") ? "&" : "?"}file-revision=${encodeURIComponent(media.fileRevision)}`;

/**
 * Gives waiting images, videos and audio their minted URLs; returns the image and video paths
 * still without one. Audio is left out: it asks for its URL once it is in view.
 */
export function applyImages(
  root: ParentNode,
  images: Readonly<Record<string, MintedMedia>>,
  resolve: M,
): Array<ImageRequest> {
  const pending = new Map<string, ImageRequest>();
  for (const video of root.querySelectorAll<HTMLElement>(VIDEO_SELECTOR)) {
    const path = video.getAttribute(VIDEO_PATH_ATTR) ?? "";
    const media = images[path];
    if (media === undefined) {
      pending.set(path, { path, hostOnly: video.dataset.t3ImageHostOnly !== undefined });
      continue;
    }
    setAttribute(
      video,
      "src",
      media.url === null ? "" : media.url + (video.dataset.t3VideoFragment ?? ""),
    );
    setAttribute(video, "reason", media.reason ?? "");
    setAttribute(video, "unavailable", media.url === null ? "true" : "false");
  }
  for (const audio of root.querySelectorAll<HTMLElement>(AUDIO_SELECTOR)) {
    const media = images[audio.getAttribute(AUDIO_PATH_ATTR) ?? ""];
    if (media === undefined) continue;
    setAttribute(audio, "src", audioSrc(media));
    setAttribute(audio, "unavailable", media.url === null ? "true" : "false");
  }
  for (const img of root.querySelectorAll<HTMLImageElement>(`img[${PATH_ATTR}]:not([src])`)) {
    const path = img.getAttribute(PATH_ATTR) ?? "";
    const media = images[path];
    if (media === undefined) {
      pending.set(path, { path, hostOnly: img.dataset.t3ImageHostOnly !== undefined });
      continue;
    }
    if (media.url === null) {
      // apps/web: a standalone image says so in its frame, an inline one becomes the chip.
      const frame = waitingFrameOf(img);
      if (frame !== null && img.dataset.t3Standalone !== undefined) {
        failFrame(frame, img.alt, resolve, detailOf(media, resolve));
      } else {
        (frame ?? img).replaceWith(
          imageFallback(
            img.alt,
            resolve,
            "image",
            detailOf(media, resolve),
            frame?.dataset.markdownCopy,
          ),
        );
      }
      continue;
    }
    // apps/web: an authored size wins; else the size the server read sizes the image and frame.
    if (img.dataset.t3AuthoredSize === undefined) {
      const known = authoredMediaSize(
        media.width === undefined ? null : String(media.width),
        media.height === undefined ? null : String(media.height),
      );
      if (known !== null) Object.assign(img.style, known);
    }
    img.decoding = "async";
    img.src = media.url;
    showWhenDecoded(img, HOST_IMAGE_CLASS, resolve);
  }
  return [...pending.values()];
}

/** A gallery image drawn from a host file: its path, and whether only the thread's host has it. */
export interface HostImage {
  readonly path: string;
  readonly hostOnly: boolean;
}

/**
 * apps/web markdownImageGallery: the previewable images of the pressed one's `data-image-gallery`
 * scope (a pull request body drawn in segments), else of its message, and the pressed one's place.
 * Each image is named for its media actions as apps/web's mediaFileName, from its path or URL;
 * `hosts` says which came from host files, beside `items`.
 */
export function imageGallery(
  root: ParentNode,
  pressed: HTMLImageElement,
): {
  readonly items: Array<LightboxItem>;
  readonly index: number;
  readonly hosts: Array<HostImage | null>;
} {
  const items: Array<LightboxItem> = [];
  const hosts: Array<HostImage | null> = [];
  let index = 0;
  const scope = pressed.closest("[data-image-gallery]") ?? root;
  for (const img of scope.querySelectorAll<HTMLImageElement>("img[data-t3-image][src]")) {
    if (img === pressed) index = items.length;
    const path = img.getAttribute(PATH_ATTR);
    const reference =
      path === null ? mediaUrlReference(img.getAttribute("src") ?? "") : mediaFileReference(path);
    const fileName = reference === undefined ? undefined : mediaReferenceFileName(reference);
    items.push({
      src: img.currentSrc || img.src,
      name: img.alt.trim() || "image",
      kind: "image",
      remote: path === null,
      ...(fileName === undefined ? {} : { fileName }),
    });
    hosts.push(
      path === null ? null : { path, hostOnly: img.dataset.t3ImageHostOnly !== undefined },
    );
  }
  return { items, index, hosts };
}

/** The host video a player's Retry came from, to mint its URL again; null for a web video. */
export function videoRetryRequest(target: EventTarget | null): ImageRequest | null {
  if (!(target instanceof Element)) return null;
  const video = target.closest<HTMLElement>(VIDEO_SELECTOR);
  const path = video?.getAttribute(VIDEO_PATH_ATTR);
  if (video == null || path == null) return null;
  return { path, hostOnly: video.dataset.t3ImageHostOnly !== undefined };
}

/** The host audio file whose chip came into view, to mint its URL. */
export function audioSourceRequest(target: EventTarget | null): ImageRequest | null {
  const path = audioPath(target);
  return path === null ? null : { path, hostOnly: false };
}

/** The host audio file a chip asked to open in the Files panel. */
export function audioPath(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLElement>(AUDIO_SELECTOR)?.getAttribute(AUDIO_PATH_ATTR) ?? null;
}
