import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { createCanvas } from "~/lib/imageCanvas";
import { encodeCanvas, readFileAsDataUrl } from "~/lib/imageCompression";
import {
  collectHttpsCssUrls,
  computeExportCropRect,
  computeExportDimensions,
  type ExportCropRect,
  isHttpsUrl,
  isValidXmlAttributeName,
  rewriteCssUrls,
  stripInvalidXmlChars,
  TRANSPARENT_PIXEL_DATA_URL,
} from "./designExport.logic";

const IMAGE_INLINE_TIMEOUT_MS = 4_000;
const TOTAL_INLINE_BUDGET_MS = 10_000;
const IMAGE_INLINE_CONCURRENCY = 6;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const PROBE_IFRAME_TIMEOUT_MS = 2_000;

const BLOCKED_TAGS = new Set([
  "script",
  "noscript",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "base",
  "link",
]);
const URL_ATTRS = new Set(["href", "xlink:href", "src", "action", "formaction"]);
const UNSAFE_SCHEME = /^\s*(?:javascript|vbscript):/i;
const XLINK_NAMESPACE = "http://www.w3.org/1999/xlink";
const XHTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

const CANVAS_BG_PROPS = [
  "backgroundColor",
  "backgroundImage",
  "backgroundPosition",
  "backgroundSize",
  "backgroundRepeat",
  "backgroundOrigin",
  "backgroundClip",
] as const;

export async function fetchBoardSourceHtml(
  refreshAssetUrl: () => Promise<string | null>,
): Promise<string> {
  const assetUrl = await refreshAssetUrl();
  if (!assetUrl) throw new Error(m(msg("Reconnect to the environment and try again.")));
  const url = new URL(assetUrl);
  url.searchParams.set("download", "1");
  const response = await fetch(url);
  if (!response.ok) throw new Error(m(msg("The board could not be loaded. Try again.")));
  return response.text();
}

export function downloadBlob(blob: Blob, fileName: string): void {
  // Blob downloads keep desktop's custom app scheme from navigating to an external browser.
  const downloadUrl = URL.createObjectURL(blob);
  setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
  const anchor = document.createElement("a");
  anchor.href = downloadUrl;
  anchor.download = fileName;
  anchor.click();
}

async function resolveImageMimeType(blob: Blob): Promise<string | null> {
  const reported = blob.type.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (reported.startsWith("image/")) return reported;
  const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const sniffed = imageMimeTypeFromBytes(header);
  if (sniffed) return sniffed;
  if (reported === "" || reported === "text/xml" || reported === "application/xml") {
    const head = (await blob.slice(0, 256).text()).trimStart();
    if (head.startsWith("<svg") || head.startsWith("<?xml")) return "image/svg+xml";
  }
  return null;
}

async function fetchExternalImageBlob(url: string, timeoutMs: number): Promise<Blob | null> {
  if (timeoutMs <= 0) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      mode: "cors",
      credentials: "omit",
      signal: controller.signal,
    }).catch(() => null);
    if (response?.ok) {
      const blob = await response.blob().catch(() => null);
      if (blob && blob.size > 0 && blob.size <= MAX_INLINE_IMAGE_BYTES) return blob;
    }
    const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
    if (typeof desktop?.readMedia === "function" && !controller.signal.aborted) {
      const native = await Promise.race([
        desktop.readMedia(url).catch(() => null),
        new Promise<null>((resolve) => {
          controller.signal.addEventListener("abort", () => resolve(null), { once: true });
        }),
      ]);
      if (
        native &&
        native.status >= 200 &&
        native.status < 300 &&
        native.data.byteLength > 0 &&
        native.data.byteLength <= MAX_INLINE_IMAGE_BYTES
      ) {
        return new Blob([new Uint8Array(native.data)], { type: native.mimeType });
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function inlineExternalImage(url: string, deadline: number): Promise<string | null> {
  const remaining = Math.min(IMAGE_INLINE_TIMEOUT_MS, deadline - Date.now());
  const blob = await fetchExternalImageBlob(url, remaining);
  if (!blob) return null;
  const mimeType = await resolveImageMimeType(blob);
  if (!mimeType) return null;
  const normalized = blob.type === mimeType ? blob : new Blob([blob], { type: mimeType });
  return readFileAsDataUrl(normalized).catch(() => null);
}

async function inlineExternalUrls(
  urls: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, string | null>> {
  const results = new Map<string, string | null>();
  if (urls.length === 0) return results;
  const deadline = Date.now() + TOTAL_INLINE_BUDGET_MS;
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < urls.length) {
      const url = urls[nextIndex]!;
      nextIndex += 1;
      results.set(url, await inlineExternalImage(url, deadline));
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(IMAGE_INLINE_CONCURRENCY, urls.length) }, () => worker()),
  );
  return results;
}

function sanitizeDocument(doc: Document): void {
  const comments: Node[] = [];
  const walker = doc.createTreeWalker(doc.documentElement, NodeFilter.SHOW_COMMENT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    comments.push(node);
  }
  for (const comment of comments) comment.parentNode?.removeChild(comment);

  const elements = [...doc.documentElement.querySelectorAll("*")];
  for (const element of [doc.documentElement, ...elements]) {
    if (!element.isConnected && element !== doc.documentElement) continue;
    const tag = element.tagName.toLowerCase();
    if (BLOCKED_TAGS.has(tag) || (tag === "meta" && element.hasAttribute("http-equiv"))) {
      element.remove();
      continue;
    }
    for (const attr of Array.from(element.attributes)) {
      const lower = attr.name.toLowerCase();
      if (
        lower.startsWith("on") ||
        lower.startsWith("data-k2-") ||
        !isValidXmlAttributeName(attr.name) ||
        (URL_ATTRS.has(lower) && UNSAFE_SCHEME.test(attr.value))
      ) {
        element.removeAttribute(attr.name);
      }
    }
    if (tag === "img") {
      element.removeAttribute("srcset");
      element.removeAttribute("loading");
      element.removeAttribute("decoding");
      element.removeAttribute("crossorigin");
      element.removeAttribute("referrerpolicy");
    } else if (tag === "source") {
      element.removeAttribute("srcset");
    }
  }
}

function collectExternalImageUrls(doc: Document): ReadonlyArray<string> {
  const urls = new Set<string>();
  for (const img of doc.querySelectorAll("img[src]")) {
    const src = img.getAttribute("src")?.trim() ?? "";
    if (isHttpsUrl(src)) urls.add(src);
  }
  for (const image of doc.querySelectorAll("image")) {
    const href = (
      image.getAttribute("href") ??
      image.getAttributeNS(XLINK_NAMESPACE, "href") ??
      ""
    ).trim();
    if (isHttpsUrl(href)) urls.add(href);
  }
  for (const style of doc.querySelectorAll("style")) {
    for (const url of collectHttpsCssUrls(style.textContent ?? "")) urls.add(url);
  }
  for (const element of doc.querySelectorAll("[style]")) {
    for (const url of collectHttpsCssUrls(element.getAttribute("style") ?? "")) urls.add(url);
  }
  return [...urls];
}

function applyInlinedImages(doc: Document, resolved: ReadonlyMap<string, string | null>): void {
  for (const img of doc.querySelectorAll("img[src]")) {
    const src = img.getAttribute("src")?.trim() ?? "";
    if (src.startsWith("data:")) continue;
    img.setAttribute(
      "src",
      (isHttpsUrl(src) ? resolved.get(src) : null) ?? TRANSPARENT_PIXEL_DATA_URL,
    );
  }
  for (const image of doc.querySelectorAll("image")) {
    const href = image.getAttribute("href")?.trim();
    if (href && !href.startsWith("data:") && !href.startsWith("#")) {
      image.setAttribute(
        "href",
        (isHttpsUrl(href) ? resolved.get(href) : null) ?? TRANSPARENT_PIXEL_DATA_URL,
      );
    }
    const xlinkHref = image.getAttributeNS(XLINK_NAMESPACE, "href")?.trim();
    if (xlinkHref && !xlinkHref.startsWith("data:") && !xlinkHref.startsWith("#")) {
      image.setAttributeNS(
        XLINK_NAMESPACE,
        "xlink:href",
        (isHttpsUrl(xlinkHref) ? resolved.get(xlinkHref) : null) ?? TRANSPARENT_PIXEL_DATA_URL,
      );
    }
  }
  for (const style of doc.querySelectorAll("style")) {
    style.textContent = rewriteCssUrls(style.textContent ?? "", resolved);
  }
  for (const element of doc.querySelectorAll("[style]")) {
    element.setAttribute("style", rewriteCssUrls(element.getAttribute("style") ?? "", resolved));
  }
}

function isTransparentBackground(style: CSSStyleDeclaration): boolean {
  const color = style.backgroundColor;
  const noColor = color === "" || color === "transparent" || color === "rgba(0, 0, 0, 0)";
  return noColor && (style.backgroundImage === "" || style.backgroundImage === "none");
}

/**
 * Measures CSS canvas background propagation (`body` -> viewport when `html` is transparent)
 * inside a script-less sandboxed iframe so `<foreignObject>` paints the full board background
 * identically to the live board frame without altering `body` layout.
 */
async function probeCanvasBackground(
  serializedHtml: string,
  width: number,
  height: number,
): Promise<{
  readonly styles: Partial<Record<(typeof CANVAS_BG_PROPS)[number], string>>;
  readonly fromBody: boolean;
} | null> {
  if (typeof document === "undefined" || !document.body) return null;
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-same-origin");
  iframe.setAttribute("aria-hidden", "true");
  iframe.tabIndex = -1;
  iframe.style.position = "fixed";
  iframe.style.left = "-99999px";
  iframe.style.top = "0";
  iframe.style.width = `${width}px`;
  iframe.style.height = `${height}px`;
  iframe.style.border = "0";
  iframe.style.opacity = "0";
  iframe.style.pointerEvents = "none";

  const csp =
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'\">";
  iframe.srcdoc = `<!DOCTYPE html>${serializedHtml.replace(/<head\b([^>]*)>/i, `<head$1>${csp}`)}`;

  try {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, PROBE_IFRAME_TIMEOUT_MS);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      iframe.addEventListener("load", done, { once: true });
      iframe.addEventListener("error", done, { once: true });
      document.body.appendChild(iframe);
    });
    const win = iframe.contentWindow;
    const frameDoc = iframe.contentDocument;
    if (!win || !frameDoc?.documentElement) return null;
    const htmlStyle = win.getComputedStyle(frameDoc.documentElement);
    const fromBody =
      isTransparentBackground(htmlStyle) &&
      frameDoc.body !== null &&
      !isTransparentBackground(win.getComputedStyle(frameDoc.body));
    const sourceStyle = !isTransparentBackground(htmlStyle)
      ? htmlStyle
      : fromBody && frameDoc.body
        ? win.getComputedStyle(frameDoc.body)
        : null;
    if (!sourceStyle) return null;
    const styles: Partial<Record<(typeof CANVAS_BG_PROPS)[number], string>> = {};
    for (const prop of CANVAS_BG_PROPS) {
      const value = sourceStyle[prop];
      if (value) styles[prop] = value;
    }
    return { styles, fromBody };
  } catch {
    return null;
  } finally {
    iframe.remove();
  }
}

function buildForeignObjectSvg(
  doc: Document,
  width: number,
  height: number,
  canvasBackground: {
    readonly styles: Partial<Record<(typeof CANVAS_BG_PROPS)[number], string>>;
    readonly fromBody: boolean;
  } | null,
): string {
  const head = doc.head ?? doc.documentElement.insertBefore(doc.createElement("head"), doc.body);
  const frameStyle = doc.createElement("style");
  frameStyle.textContent = `html{width:${width}px!important;height:${height}px!important;overflow:hidden!important;}`;
  head.appendChild(frameStyle);

  if (canvasBackground) {
    for (const prop of CANVAS_BG_PROPS) {
      const value = canvasBackground.styles[prop];
      if (value) doc.documentElement.style[prop] = value;
    }
    // CSS Backgrounds 3 §2.11.2: when body's background propagates to the canvas, body does not paint it again.
    if (canvasBackground.fromBody && doc.body) {
      doc.body.style.setProperty("background-color", "transparent", "important");
      doc.body.style.setProperty("background-image", "none", "important");
    }
  }

  doc.documentElement.setAttribute("xmlns", XHTML_NAMESPACE);
  const serialized = new XMLSerializer().serializeToString(doc.documentElement);
  return [
    `<svg xmlns="${SVG_NAMESPACE}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    `<foreignObject x="0" y="0" width="${width}" height="${height}">${serialized}</foreignObject>`,
    "</svg>",
  ].join("");
}

async function decodeSvgImage(svg: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  try {
    await image.decode();
    return image;
  } catch (cause) {
    throw new Error(m(msg("The board image could not be rendered.")), { cause });
  }
}

export async function renderBoardHtmlToPng(
  html: string,
  size: { readonly width: number; readonly height: number },
  options?: { readonly crop?: ExportCropRect },
): Promise<Blob> {
  const dims = computeExportDimensions(size.width, size.height);
  const crop = options?.crop === undefined ? null : computeExportCropRect(options.crop, dims);
  if (options?.crop !== undefined && crop === null) {
    throw new Error(m(msg("The selected element has no visible area on the board.")));
  }

  const doc = new DOMParser().parseFromString(stripInvalidXmlChars(html), "text/html");
  sanitizeDocument(doc);

  const externalUrls = collectExternalImageUrls(doc);
  const resolved = await inlineExternalUrls(externalUrls);
  applyInlinedImages(doc, resolved);

  const probeHtml = doc.documentElement.outerHTML;
  const canvasBackground = await probeCanvasBackground(probeHtml, dims.width, dims.height);
  const svg = buildForeignObjectSvg(doc, dims.width, dims.height, canvasBackground);
  const image = await decodeSvgImage(svg);

  const surface = createCanvas(dims.canvasWidth, dims.canvasHeight, "srgb");
  if (!surface) throw new Error(m(msg("A canvas is unavailable to export this board.")));
  const { canvas, context } = surface;
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, dims.canvasWidth, dims.canvasHeight);
  context.drawImage(image, 0, 0, dims.canvasWidth, dims.canvasHeight);

  let outputCanvas = canvas;
  if (
    crop !== null &&
    (crop.x !== 0 ||
      crop.y !== 0 ||
      crop.width !== dims.canvasWidth ||
      crop.height !== dims.canvasHeight)
  ) {
    const cropped = createCanvas(crop.width, crop.height, "srgb");
    if (!cropped) throw new Error(m(msg("A canvas is unavailable to export this board.")));
    cropped.context.drawImage(
      canvas,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      0,
      0,
      crop.width,
      crop.height,
    );
    outputCanvas = cropped.canvas;
  }

  const blob = await encodeCanvas(outputCanvas, "srgb", 1, "image/png");
  if (!blob) throw new Error(m(msg("The board image could not be encoded.")));
  return blob;
}

export async function exportBoardPng(input: {
  readonly width: number;
  readonly height: number;
  readonly crop?: ExportCropRect;
  readonly refreshAssetUrl: () => Promise<string | null>;
}): Promise<Blob> {
  if (input.crop !== undefined) {
    const dims = computeExportDimensions(input.width, input.height);
    if (computeExportCropRect(input.crop, dims) === null) {
      throw new Error(m(msg("The selected element has no visible area on the board.")));
    }
  }
  const html = await fetchBoardSourceHtml(input.refreshAssetUrl);
  return renderBoardHtmlToPng(
    html,
    { width: input.width, height: input.height },
    input.crop === undefined ? undefined : { crop: input.crop },
  );
}
