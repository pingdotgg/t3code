/**
 * Reads a work item attachment by GUID through `az devops invoke` (a GET; `az` keeps its token),
 * only in the checkout's own organization, and answers only image and video bytes.
 * @module source-control-azure-devops/server/azureDevOpsMediaFetch
 */
import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClientRequest, HttpClientResponse } from "effect/http";

import { azureDevOpsAttachment } from "../shared/azureDevOpsMedia.ts";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";

/** Larger attachments are left to the link; the asset route streams nothing bigger. */
export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
/** What the server keeps of recently read attachments, so a reopened item reads no `az`. */
const CACHE_BYTES = 48 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 60_000;

/** The media type the bytes themselves say, for the kinds a page can show; null otherwise. */
export function sniffMediaType(bytes: Uint8Array): string | null {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  const ascii = (offset: number, text: string) =>
    [...text].every((char, index) => bytes[offset + index] === char.charCodeAt(0));
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(0, "BM")) return "image/bmp";
  if (ascii(4, "ftyp")) return ascii(8, "qt  ") ? "video/quicktime" : "video/mp4";
  if (starts(0x1a, 0x45, 0xdf, 0xa3)) return "video/webm";
  // SVG is a document; the asset route serves it under a sandboxing policy.
  const head = new TextDecoder().decode(bytes.subarray(0, 512)).trimStart().toLowerCase();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) {
    return "image/svg+xml";
  }
  return null;
}

/**
 * Whether the checkout the media is shown for is in the attachment's organization. A legacy
 * organization's checkout names its project first, not its organization, so it is not read.
 */
export function attachmentAllowed(
  attachment: { readonly organizationUrl: string; readonly organization: string },
  repository: string | undefined,
): boolean {
  if (!attachment.organizationUrl.startsWith("https://dev.azure.com/")) return false;
  const owner = repository?.split("/")[0]?.trim().toLowerCase();
  return owner !== undefined && owner === attachment.organization.toLowerCase();
}

export const make = Effect.gen(function* () {
  const azure = yield* AzureDevOpsCli.AzureDevOpsCli;
  const fs = yield* FileSystem.FileSystem;
  // Insertion order is age; a hit moves to the back.
  const cache = new Map<string, { readonly bytes: Blob; readonly type: string }>();
  let cachedBytes = 0;
  const remember = (key: string, entry: { readonly bytes: Blob; readonly type: string }) => {
    cache.set(key, entry);
    cachedBytes += entry.bytes.size;
    for (const [oldest, value] of cache) {
      if (cachedBytes <= CACHE_BYTES) break;
      cache.delete(oldest);
      cachedBytes -= value.bytes.size;
    }
  };

  const read = Effect.fnUntraced(function* (attachment: {
    readonly organizationUrl: string;
    readonly id: string;
  }) {
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-azure-media-" });
    const file = `${directory}/attachment`;
    yield* azure.execute({
      cwd: directory,
      timeoutMs: FETCH_TIMEOUT_MS,
      args: [
        "devops",
        "invoke",
        "--detect",
        "false",
        "--organization",
        attachment.organizationUrl,
        "--area",
        "wit",
        "--resource",
        "attachments",
        "--api-version",
        "7.1",
        "--route-parameters",
        `id=${attachment.id}`,
        "--accept-media-type",
        "application/octet-stream",
        "--out-file",
        file,
        "--only-show-errors",
        "--output",
        "none",
      ],
    });
    const info = yield* fs.stat(file);
    if (Number(info.size) > MAX_MEDIA_BYTES) return "too-large" as const;
    const bytes = yield* fs.readFile(file);
    const type = sniffMediaType(bytes);
    return type === null
      ? ("unsupported" as const)
      : { bytes: new Blob([new Uint8Array(bytes)], { type }), type };
  }, Effect.scoped);

  return Effect.fn("AzureDevOpsMediaFetch.fetchMedia")(function* (
    request: SourceControlMediaRequest,
  ) {
    const url = URL.parse(request.url);
    const attachment = url === null ? null : azureDevOpsAttachment(url);
    if (attachment === null || !attachmentAllowed(attachment, request.repository)) return null;
    const key = `${attachment.organizationUrl.toLowerCase()}|${attachment.id}`;
    let entry = cache.get(key);
    if (entry !== undefined) {
      cache.delete(key);
      cache.set(key, entry);
    } else {
      const outcome = yield* read(attachment).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("An Azure DevOps attachment could not be read.", {
            reason: "_tag" in error ? error._tag : "unknown",
          }),
        ),
        Effect.orElseSucceed(() => "failed" as const),
      );
      if (typeof outcome === "string") {
        return HttpClientResponse.fromWeb(
          HttpClientRequest.get(request.url),
          new Response(null, {
            status: outcome === "failed" ? 502 : outcome === "too-large" ? 413 : 415,
          }),
        );
      }
      entry = outcome;
      remember(key, entry);
    }
    return HttpClientResponse.fromWeb(
      HttpClientRequest.get(request.url),
      new Response(entry.bytes, {
        status: 200,
        headers: {
          "content-type": entry.type,
          "content-length": String(entry.bytes.size),
          // The GUID addresses these bytes for good.
          "cache-control": "private, max-age=31536000, immutable",
        },
      }),
    );
  });
});
