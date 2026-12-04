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

function imageFallback(alt: string, resolve: M): HTMLSpanElement {
  const span = document.createElement("span");
  span.className =
    "inline-flex items-center gap-1.5 rounded-md border border-border/40 bg-muted/40 px-2 py-1 text-xs text-muted-foreground";
  span.setAttribute("data-thread-find-ignore", "");
  span.append(
    createElement(TriangleAlert, { width: 14, height: 14, "aria-hidden": "true" }),
    [resolve(msg("Image unavailable")), alt].filter(Boolean).join(" · "),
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
 * origin. Non-image files become links the file chips pick up; a host image waits for its URL.
 */
export function prepareImages(
  root: ParentNode,
  cwd: string | undefined,
  canResolve: boolean,
  resolve: M,
): void {
  for (const img of root.querySelectorAll<HTMLImageElement>("img")) {
    // A context chip's thumbnail is a minted URL its owner drew, not markdown.
    if (img.closest("pre") !== null || img.dataset.contextChipThumbnail !== undefined) continue;
    const raw = img.getAttribute("src");
    const alt = img.getAttribute("alt") ?? "";
    const source = classifyMarkdownImageSource(raw, cwd);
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

/** Gives waiting images their minted URLs; returns the paths still without one. */
export function applyImages(
  root: ParentNode,
  images: Readonly<Record<string, string | null>>,
  resolve: M,
): Array<ImageRequest> {
  const pending = new Map<string, ImageRequest>();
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
