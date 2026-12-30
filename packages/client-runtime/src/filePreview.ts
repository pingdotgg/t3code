import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";
import { translatableError } from "./errors/translatable.ts";
import {
  decodeFilePreviewText,
  FILE_TEXT_PREVIEW_MAX_BYTES,
  isFilePreviewDecodeError,
} from "@t3tools/shared/filePreview";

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

function declaresHtmlEncoding(html: string): boolean {
  // Each match consumes its whole tag: one pattern for tag and attribute rescans the page from
  // every unclosed `<meta`.
  for (const [tag] of html.matchAll(/<(?:meta|\?xml)\b[^>]*/gi)) {
    if ((tag[1] === "?" ? /\bencoding\s*=/i : /\bcharset\s*=/i).test(tag)) return true;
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

export const ANDROID_WEBVIEW_LOAD_TIMEOUT_MS = 15_000;
export const ASSET_URL_REFRESH_TIMEOUT_MS = 10_000;

export interface AndroidWebViewLoadWatchdog {
  readonly noteProgress: (progress: number) => void;
  readonly noteCommit: (url?: string) => boolean;
  readonly stop: () => void;
}

export const normalizeDocumentUrl = (url: string) =>
  (url.split("#", 1)[0] ?? "").replace(/\/+$/, "");

/** Bounds a silent Android WebView load until progress advances or the main document commits. */
export function createAndroidWebViewLoadWatchdog(
  os: string,
  documentUrl: string | null,
  onTimeout: () => void,
  timeoutMs = ANDROID_WEBVIEW_LOAD_TIMEOUT_MS,
): AndroidWebViewLoadWatchdog | null {
  if (os !== "android" || documentUrl === null || !/^https?:/i.test(documentUrl)) return null;
  const expectedUrl = normalizeDocumentUrl(documentUrl);
  let stopped = false;
  let lastProgress = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    timer = undefined;
  };
  const arm = () => {
    clearTimeout(timer);
    // oxlint-disable-next-line effecttsgo/global-timers -- Mobile WebView effects call this outside an Effect runtime.
    timer = setTimeout(() => {
      if (stopped) return;
      stop();
      onTimeout();
    }, timeoutMs);
  };
  arm();
  return {
    noteProgress: (progress) => {
      if (stopped || !Number.isFinite(progress) || progress <= lastProgress) return;
      lastProgress = progress;
      arm();
    },
    noteCommit: (url) => {
      if (stopped || (url !== undefined && normalizeDocumentUrl(url) !== expectedUrl)) return false;
      stop();
      return true;
    },
    stop,
  };
}

/** Runs an asset URL refresh with a deadline and optional abort signal, resolving null on failure. */
export function refreshAssetUrlWithTimeout(
  refresh: (signal: AbortSignal) => Promise<string | null>,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
): Promise<string | null> {
  const { signal, timeoutMs = ASSET_URL_REFRESH_TIMEOUT_MS } = options;
  if (signal?.aborted) return Promise.resolve(null);
  const controller = new AbortController();
  return new Promise<string | null>((resolve) => {
    const finish = (value: string | null) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve(value);
    };
    const abort = () => {
      controller.abort();
      finish(null);
    };
    signal?.addEventListener("abort", abort, { once: true });
    // oxlint-disable-next-line effecttsgo/global-timers -- Mobile WebView retries call this outside an Effect runtime.
    const timer = setTimeout(abort, timeoutMs);
    void refresh(controller.signal).then(
      (url) => finish(controller.signal.aborted ? null : url),
      () => finish(null),
    );
  });
}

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
