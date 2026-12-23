import { decodeUndeclaredUtf8Html } from "@t3tools/client-runtime/file-preview";
import { filePreviewKind, hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { isSvgAttachment } from "@t3tools/shared/image";
import * as Base64 from "effect/encoding/Base64";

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

/**
 * A URL for a local file, such as a draft attachment: SVG as a data: URL, like archive images.
 * Browsers read a page that declares no encoding as Windows-1252, so undeclared UTF-8 is labeled.
 */
export async function localFileUrl(
  file: Blob,
  name: string,
): Promise<{ readonly url: string; readonly revoke: () => void }> {
  if (isSvgAttachment({ name, mimeType: file.type })) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return { url: `data:image/svg+xml;base64,${Base64.encode(bytes)}`, revoke: () => undefined };
  }
  const needsUtf8Label =
    filePreviewKind({ name, mimeType: file.type }) === "html" &&
    decodeUndeclaredUtf8Html(await file.arrayBuffer()) !== null;
  const url = URL.createObjectURL(
    needsUtf8Label ? file.slice(0, file.size, "text/html;charset=utf-8") : file,
  );
  return { url, revoke: () => URL.revokeObjectURL(url) };
}
