import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { isSvgAttachment } from "@t3tools/shared/image";
import * as Base64 from "effect/encoding/Base64";

const HTML_ENCODING_SCAN_BYTES = 64 * 1024;
const HTML_ATTRIBUTE = /(?:^|\s)([A-Za-z][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

function htmlAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of tag.matchAll(HTML_ATTRIBUTE)) {
    attributes.set(match[1]!.toLowerCase(), match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attributes;
}

function hasHtmlEncodingDeclaration(bytes: Uint8Array): boolean {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return true;

  const prefix = new TextDecoder("windows-1252")
    .decode(bytes)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, "");
  for (const match of prefix.matchAll(/<meta\b[^>]*>/gi)) {
    const attributes = htmlAttributes(match[0]);
    if (attributes.has("charset")) return true;
    if (
      attributes.get("http-equiv")?.toLowerCase() === "content-type" &&
      /(?:^|[;\s])charset\s*=/i.test(attributes.get("content") ?? "")
    ) {
      return true;
    }
  }
  return false;
}

function isUtf8Prefix(bytes: Uint8Array, complete: boolean): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: !complete });
    return true;
  } catch {
    return false;
  }
}

function hasCharsetMimeParameter(mimeType: string): boolean {
  return mimeType
    .split(";")
    .slice(1)
    .some((parameter) => parameter.split("=", 1)[0]?.trim().toLowerCase() === "charset");
}

async function prepareLocalHtmlPreviewFile(file: Blob, name: string): Promise<Blob> {
  const mimeType = file.type.split(";", 1)[0]?.trim().toLowerCase();
  const isHtml =
    mimeType === "text/html" ||
    ((!mimeType || mimeType === "application/octet-stream") && /\.html?$/i.test(name));
  if (!isHtml || hasCharsetMimeParameter(file.type)) return file;

  try {
    const prefix = new Uint8Array(await file.slice(0, HTML_ENCODING_SCAN_BYTES).arrayBuffer());
    if (
      hasHtmlEncodingDeclaration(prefix) ||
      !isUtf8Prefix(prefix, file.size <= HTML_ENCODING_SCAN_BYTES)
    )
      return file;
    return new Blob([file], { type: "text/html;charset=utf-8" });
  } catch {
    return file;
  }
}

/**
 * A URL an `<img>` can show for an image taken out of an archive. SVG uses a data: URL, which
 * has an opaque origin wherever it is opened; other types use a blob: URL.
 */
export function archiveImageUrl(
  path: string,
  bytes: Uint8Array<ArrayBuffer>,
): { readonly url: string; readonly revoke: () => void } {
  const mimeType =
    hostPreviewMimeTypeFromExtension(path.slice(path.lastIndexOf("."))) ??
    "application/octet-stream";
  if (mimeType === "image/svg+xml") {
    return { url: `data:${mimeType};base64,${Base64.encode(bytes)}`, revoke: () => undefined };
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
  return { url, revoke: () => URL.revokeObjectURL(url) };
}

/** A URL for a local file, such as a draft attachment: SVG as a data: URL, like archive images. */
export async function localFileUrl(
  file: Blob,
  name: string,
): Promise<{ readonly url: string; readonly revoke: () => void }> {
  if (isSvgAttachment({ name, mimeType: file.type })) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return { url: `data:image/svg+xml;base64,${Base64.encode(bytes)}`, revoke: () => undefined };
  }
  const previewFile = await prepareLocalHtmlPreviewFile(file, name);
  const url = URL.createObjectURL(previewFile);
  return { url, revoke: () => URL.revokeObjectURL(url) };
}
