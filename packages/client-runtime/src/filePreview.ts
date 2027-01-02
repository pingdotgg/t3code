import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";
import { translatableError } from "./errors/translatable.ts";
import {
  decodeFilePreviewText,
  FILE_TEXT_PREVIEW_MAX_BYTES,
  hostPreviewMimeTypeFromExtension,
  isFilePreviewDecodeError,
} from "@t3tools/shared/filePreview";
import { GENERIC_MIME_TYPES } from "@t3tools/shared/image";

/** The type another app is given for a file. Hosts label binary documents generic or plain text. */
export function externalFileMimeType(file: {
  readonly name: string;
  readonly mimeType: string;
}): string {
  // Android matches types by case, so a specific one keeps the case it came with.
  const reported = file.mimeType.split(";", 1)[0]?.trim() ?? "";
  const mimeType = reported.toLowerCase();
  if (mimeType && mimeType !== "text/plain" && !GENERIC_MIME_TYPES.has(mimeType)) return reported;
  const dot = file.name.lastIndexOf(".");
  const inferred = dot > 0 ? hostPreviewMimeTypeFromExtension(file.name.slice(dot)) : null;
  return inferred ?? (mimeType || "application/octet-stream");
}

const OFFICE_DOCUMENT_TYPES = new Map([
  [".doc", "application/msword"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".docm", "application/vnd.ms-word.document.macroenabled.12"],
  [".dotx", "application/vnd.openxmlformats-officedocument.wordprocessingml.template"],
  [".dotm", "application/vnd.ms-word.template.macroenabled.12"],
  [".xls", "application/vnd.ms-excel"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".xlsm", "application/vnd.ms-excel.sheet.macroenabled.12"],
  [".xltx", "application/vnd.openxmlformats-officedocument.spreadsheetml.template"],
  [".xltm", "application/vnd.ms-excel.template.macroenabled.12"],
  [".ppt", "application/vnd.ms-powerpoint"],
  [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  [".pptm", "application/vnd.ms-powerpoint.presentation.macroenabled.12"],
  [".ppsx", "application/vnd.openxmlformats-officedocument.presentationml.slideshow"],
  [".ppsm", "application/vnd.ms-powerpoint.slideshow.macroenabled.12"],
  [".potx", "application/vnd.openxmlformats-officedocument.presentationml.template"],
  [".potm", "application/vnd.ms-powerpoint.template.macroenabled.12"],
]);

export function officeDocumentMimeType(path: string): string | null {
  return OFFICE_DOCUMENT_TYPES.get(path.slice(path.lastIndexOf(".")).toLowerCase()) ?? null;
}

export function filePreviewResponseSize(
  response: Pick<Response, "ok" | "status" | "headers">,
): number | undefined {
  if (!response.ok) return undefined;
  const encoding = response.headers.get("content-encoding");
  if (encoding && encoding.toLowerCase() !== "identity") return undefined;
  const value =
    response.status === 206
      ? response.headers.get("content-range")?.split("/").at(-1)
      : response.headers.get("content-length");
  const bytes = Number(value);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

export async function readFilePreviewSize(
  src: string,
  signal: AbortSignal,
  request: (
    src: string,
    options: { method: "HEAD"; signal: AbortSignal },
  ) => Promise<Pick<Response, "ok" | "status" | "headers">> = fetch,
): Promise<number | undefined> {
  try {
    return filePreviewResponseSize(await request(src, { method: "HEAD", signal }));
  } catch {
    return undefined;
  }
}

// Only a quote at the start of a value can hide a tag boundary. Consume unquoted values
// through their delimiter so an embedded '=' cannot restart a value on backtracking.
const HTML_ATTRIBUTE_VALUE = String.raw`"[^"]*"|'[^']*'|[^\s"'<>][^\s<>]*(?=[\s<>]|$)`;
const HTML_TAG_BODY = String.raw`(?:[^=<>]|=\s*(?:${HTML_ATTRIBUTE_VALUE}|(?=>)))*`;
// Text-only elements can contain literal comment syntax without opening an HTML comment.
const HTML_MARKUP = new RegExp(
  [
    String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))`,
    String.raw`<(title|textarea|script|style|xmp|iframe|noembed|noframes|noscript)(?=[\s/>])${HTML_TAG_BODY}>[\s\S]*?(?:<\/\1(?=[\s/>])[^>]*(?:>|$)|$)`,
    String.raw`<(\?xml|[a-z][^\s"'<>/]*)(?=[\s/>]|$)(${HTML_TAG_BODY})`,
  ].join("|"),
  "gi",
);
const HTML_ATTRIBUTE = new RegExp(
  String.raw`([^\s<>/=]+)(?:\s*=\s*(${HTML_ATTRIBUTE_VALUE}))?`,
  "g",
);

function htmlTagAttributes(body: string) {
  const attributes = new Map<string, string>();
  for (const [, name, value] of body.matchAll(HTML_ATTRIBUTE)) {
    if (name === undefined || value === undefined) continue;
    const key = name.toLowerCase();
    if (!attributes.has(key)) attributes.set(key, value.replace(/^(["'])([\s\S]*)\1$/, "$2"));
  }
  return attributes;
}

function metaTagDeclaresEncoding(body: string): boolean {
  const attributes = htmlTagAttributes(body);
  // The http-equiv value stays unread: browsers decode entities in it, so it may not say Content-Type.
  return (
    attributes.has("charset") ||
    (attributes.has("http-equiv") && /\bcharset\s*=/i.test(attributes.get("content") ?? ""))
  );
}

function declaresHtmlEncoding(html: string): boolean {
  // Most undeclared pages never mention an encoding, so they skip the walk over every tag.
  if (!/\b(?:charset|encoding)\s*=/i.test(html)) return false;
  for (const [, , name, body = ""] of html.matchAll(HTML_MARKUP)) {
    const kind = name?.toLowerCase();
    if (kind === "meta" && metaTagDeclaresEncoding(body)) return true;
    if (kind === "?xml" && htmlTagAttributes(body).has("encoding")) return true;
  }
  return false;
}

/**
 * The text of a UTF-8 page that declares no encoding, which browsers read as Windows-1252. Null for
 * any other page. A declaration wins over valid UTF-8 bytes: ISO-2022-JP is all ASCII.
 */
export function decodeUndeclaredUtf8Html(
  bytes: ArrayBuffer | Uint8Array<ArrayBuffer>,
): string | null {
  try {
    const html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return declaresHtmlEncoding(html) ? null : html;
  } catch {
    return null;
  }
}

const RETRY_DELAY_MS = 2_000;

const refusals = new WeakSet<Error>();

/**
 * Marks `error` when the host refused the file, so `downloadWithRetry` asks again only at a new
 * address. A 5xx is not that: a tunnel answers with one while its host is away.
 */
export function downloadError<E extends Error>(
  response: { readonly status?: number | undefined },
  error: E,
): E {
  const { status = 0 } = response;
  if (status >= 400 && status < 500) refusals.add(error);
  return error;
}

/**
 * Runs `download` once more when it fails, after a wait: at once, the connection is still down.
 * The second try gets a new address, or null when an app that is connecting cannot get one in time.
 */
export async function downloadWithRetry<T>(
  download: (newUrl: string | null, isRetry: boolean) => Promise<T>,
  options: {
    readonly signal: AbortSignal;
    readonly canRetry?: (cause: unknown) => boolean;
    readonly refresh?: () => Promise<string | null>;
  },
): Promise<T> {
  const { signal, canRetry = () => true, refresh } = options;
  let refusal: Error | null = null;
  try {
    return await download(null, false);
  } catch (cause) {
    if (signal.aborted || isFilePreviewDecodeError(cause) || !canRetry(cause)) throw cause;
    if (cause instanceof Error && refusals.has(cause)) refusal = cause;
    if (refusal !== null && refresh === undefined) throw refusal;
  }
  const newUrl = await Effect.runPromise(
    Effect.promise(async () => refresh?.().catch(() => null) ?? null).pipe(
      Effect.timeoutOrElse({ duration: RETRY_DELAY_MS, orElse: () => Effect.succeed(null) }),
      Effect.delay(RETRY_DELAY_MS),
    ),
    { signal },
  );
  if (refusal !== null && newUrl === null) throw refusal;
  return download(newUrl, true);
}

/** Consume only a bounded prefix, even when a host ignores the requested HTTP range. */
export async function readFilePreviewResponse(
  response: Pick<Response, "ok" | "body"> & Partial<Pick<Response, "status">>,
  signal: AbortSignal,
  sizeBytes = 0,
) {
  if (!response.ok) {
    // A streamed error body holds the connection open until GC otherwise.
    void response.body?.cancel().catch(() => undefined);
    throw downloadError(
      response,
      translatableError(msg("The file could not be loaded. Reconnect and try again.")),
    );
  }
  if (signal.aborted) throw translatableError(msg("Preview cancelled."));
  const limit = FILE_TEXT_PREVIEW_MAX_BYTES + 1;
  const reader = response.body?.getReader();
  if (!reader)
    throw translatableError(msg("Streaming file previews are unavailable in this runtime."));
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (length < limit) {
      if (signal.aborted) throw translatableError(msg("Preview cancelled."));
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value.subarray(0, limit - length);
      chunks.push(chunk);
      length += chunk.length;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel();
  }
  if (signal.aborted) throw translatableError(msg("Preview cancelled."));
  // React Native ends the body of a dropped connection without an error.
  if (length < Math.min(sizeBytes, limit))
    throw translatableError(msg("The file could not be loaded. Reconnect and try again."));
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return decodeFilePreviewText(bytes);
}

/** Tracks a monotonic revision for source text so same-length edits still invalidate caches. */
export function advanceSourceContentsRevision(
  current: { readonly contents: string; readonly revision: number },
  contents: string,
) {
  return current.contents === contents ? current : { contents, revision: current.revision + 1 };
}
