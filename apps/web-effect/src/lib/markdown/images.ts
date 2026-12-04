import { markdownImageSourceFragment } from "@t3tools/client-runtime/markdown-images";
import { classifyMarkdownImageSource } from "@t3tools/shared/markdownLinks";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { createElement, TriangleAlert } from "lucide";

import type { LightboxItem } from "../../ui/ImageLightbox.ts";

// apps/web ChatMarkdownMedia: web images load as written; a host path loads only through an asset
// URL the environment mints, never from the app's own origin.

export interface ImageRequest {
  readonly path: string;
  readonly hostOnly: boolean;
}

const IMAGE_CLASS =
  "inline-block h-auto w-auto max-h-[30rem] max-w-[min(100%,30rem)] object-contain cursor-zoom-in";
const PENDING_CLASS =
  "inline-block aspect-video w-full max-w-[min(100%,30rem)] rounded-lg border border-border/40 bg-muted/60";

const PATH_ATTR = "data-t3-image-path";

/** The web component `components/media/MarkdownVideo.ts` publishes: apps/web's MediaVideoPlayer. */
export const MARKDOWN_VIDEO_TAG = "t3-markdown-video";
const VIDEO_PATH_ATTR = "data-t3-video-path";
const VIDEO_SELECTOR = `${MARKDOWN_VIDEO_TAG}[${VIDEO_PATH_ATTR}]`;

/** apps/web markdownImageCopy: an image as Markdown, its destination escaped when it must be. */
export function markdownImageCopy(alt: string, src: string, title: string | null): string {
  const escapedAlt = alt.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
  const destination = /[\s<>()]/.test(src)
    ? `<${src
        .replaceAll("\\", "\\\\")
        .replaceAll("<", "\\<")
        .replaceAll(">", "\\>")
        .replaceAll("\n", "%0A")
        .replaceAll("\r", "%0D")}>`
    : src;
  const titleSuffix =
    title === null ? "" : ` "${title.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  return `![${escapedAlt}](${destination}${titleSuffix})`;
}

/** A protocol-relative URL takes the page's protocol, as apps/web's mediaContent does. */
const protocolRelative = (src: string) =>
  src.startsWith("//")
    ? `${typeof window !== "undefined" && window.location.protocol === "http:" ? "http:" : "https:"}${src}`
    : src;

function videoElement(img: HTMLImageElement, alt: string, locale: string): HTMLElement {
  const video = document.createElement(MARKDOWN_VIDEO_TAG);
  // The player's own box lays out; the element only carries the copy source.
  video.className = "contents";
  video.setAttribute("label", alt);
  video.setAttribute("locale", locale);
  video.setAttribute(
    "data-markdown-copy",
    markdownImageCopy(alt, img.getAttribute("src") ?? "", img.getAttribute("title")),
  );
  return video;
}

function imageFallback(
  alt: string,
  resolve: M,
  kind: "image" | "video" = "image",
): HTMLSpanElement {
  const span = document.createElement("span");
  span.className =
    "inline-flex items-center gap-1.5 rounded-md border border-border/40 bg-muted/40 px-2 py-1 text-xs text-muted-foreground";
  span.setAttribute("data-thread-find-ignore", "");
  span.append(
    createElement(TriangleAlert, { width: 14, height: 14, "aria-hidden": "true" }),
    [kind === "video" ? resolve(msg("Video unavailable")) : resolve(msg("Image unavailable")), alt]
      .filter(Boolean)
      .join(" · "),
  );
  return span;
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

/**
 * Runs on the inert template before it is attached, so a host path never loads from the app's
 * origin. Videos become apps/web's player; other non-image files become links the file chips pick
 * up; a host image or video waits for its URL.
 */
export function prepareImages(
  root: ParentNode,
  cwd: string | undefined,
  canResolve: boolean,
  resolve: M,
  locale: string,
): void {
  for (const img of root.querySelectorAll<HTMLImageElement>("img")) {
    // A context chip's thumbnail is a minted URL its owner drew, not markdown.
    if (img.closest("pre") !== null || img.dataset.contextChipThumbnail !== undefined) continue;
    const raw = img.getAttribute("src");
    const alt = img.getAttribute("alt") ?? "";
    const source = classifyMarkdownImageSource(raw, cwd);
    if (raw !== null && mediaKindFromPath(raw) === "video") {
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
      img.replaceWith(imageFallback(alt, resolve, "video"));
      continue;
    }
    if (source._tag === "Direct") {
      img.loading = "lazy";
      img.className = IMAGE_CLASS;
      makeExpandable(img, resolve);
      continue;
    }
    if (source._tag === "WorkspaceFile" && mediaKindFromPath(source.path) !== "image" && raw) {
      const anchor = document.createElement("a");
      anchor.setAttribute("href", raw);
      anchor.textContent = alt || raw;
      img.replaceWith(anchor);
      continue;
    }
    if (source._tag === "WorkspaceFile" && canResolve) {
      img.removeAttribute("src");
      img.setAttribute(PATH_ATTR, source.path);
      if (source.relative) img.dataset.t3ImageHostOnly = "";
      img.className = PENDING_CLASS;
      continue;
    }
    img.replaceWith(imageFallback(alt, resolve));
  }
}

/** Gives waiting images and videos their minted URLs; returns the paths still without one. */
export function applyImages(
  root: ParentNode,
  images: Readonly<Record<string, string | null>>,
  resolve: M,
): Array<ImageRequest> {
  const pending = new Map<string, ImageRequest>();
  for (const video of root.querySelectorAll<HTMLElement>(VIDEO_SELECTOR)) {
    const path = video.getAttribute(VIDEO_PATH_ATTR) ?? "";
    if (!(path in images)) {
      pending.set(path, { path, hostOnly: video.dataset.t3ImageHostOnly !== undefined });
      continue;
    }
    const url = images[path];
    const src =
      url === null || url === undefined ? "" : url + (video.dataset.t3VideoFragment ?? "");
    // Every write re-renders the player, so only changes are written.
    if (video.getAttribute("src") !== src) video.setAttribute("src", src);
    const unavailable = src === "" ? "true" : "false";
    if (video.getAttribute("unavailable") !== unavailable) {
      video.setAttribute("unavailable", unavailable);
    }
  }
  for (const img of root.querySelectorAll<HTMLImageElement>(`img[${PATH_ATTR}]:not([src])`)) {
    const path = img.getAttribute(PATH_ATTR) ?? "";
    if (!(path in images)) {
      pending.set(path, { path, hostOnly: img.dataset.t3ImageHostOnly !== undefined });
      continue;
    }
    const url = images[path];
    if (url === null || url === undefined) {
      img.replaceWith(imageFallback(img.alt, resolve));
      continue;
    }
    img.addEventListener("error", () => img.replaceWith(imageFallback(img.alt, resolve)), {
      once: true,
    });
    img.src = url;
    img.className = IMAGE_CLASS;
    makeExpandable(img, resolve);
  }
  return [...pending.values()];
}

/**
 * apps/web markdownImageGallery: the previewable images of the pressed one's `data-image-gallery`
 * scope (a pull request body drawn in segments), else of its message, and the pressed one's place.
 */
export function imageGallery(
  root: ParentNode,
  pressed: HTMLImageElement,
): { readonly items: Array<LightboxItem>; readonly index: number } {
  const items: Array<LightboxItem> = [];
  let index = 0;
  const scope = pressed.closest("[data-image-gallery]") ?? root;
  for (const img of scope.querySelectorAll<HTMLImageElement>("img[data-t3-image][src]")) {
    if (img === pressed) index = items.length;
    items.push({
      src: img.currentSrc || img.src,
      name: img.alt.trim() || "image",
      kind: "image",
      remote: !img.hasAttribute(PATH_ATTR),
    });
  }
  return { items, index };
}

/** The host video a player's Retry came from, to mint its URL again; null for a web video. */
export function videoRetryRequest(target: EventTarget | null): ImageRequest | null {
  if (!(target instanceof Element)) return null;
  const video = target.closest<HTMLElement>(VIDEO_SELECTOR);
  const path = video?.getAttribute(VIDEO_PATH_ATTR);
  if (video == null || path == null) return null;
  return { path, hostOnly: video.dataset.t3ImageHostOnly !== undefined };
}
