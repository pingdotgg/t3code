import { msg } from "gt-i18n";
import { translatableError } from "./errors/translatable.ts";
import { decodeFilePreviewText, FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";

/** Consume only a bounded prefix, even when a host ignores the requested HTTP range. */
export async function readFilePreviewResponse(
  response: Pick<Response, "ok" | "body">,
  signal: AbortSignal,
) {
  if (!response.ok) {
    // A streamed error body holds the connection open until GC otherwise.
    void response.body?.cancel().catch(() => undefined);
    throw translatableError(msg("The file could not be loaded. Reconnect and try again."));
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
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return decodeFilePreviewText(bytes);
}

// Android's shared Binder transaction buffer is ~1 MiB and strings parcel as UTF-16 (2 bytes/unit).
export const ANDROID_CLIPBOARD_MAX_UTF16_BYTES = 512 * 1024;

// Whole-file reads on mobile stop here; a phone lays out every source row.
export const FULL_FILE_TEXT_MAX_BYTES = 8 * 1024 * 1024;

/** Streams a 200 UTF-8 text response up to `maxBytes`, even when chunked without Content-Length. */
export async function readFullFileTextResponse(
  response: {
    readonly status: number;
    readonly headers: { get(name: string): string | null };
    readonly body: ReadableStream<Uint8Array> | null;
  },
  signal: AbortSignal,
  maxBytes = FULL_FILE_TEXT_MAX_BYTES,
  onAbort?: () => void,
): Promise<string | null> {
  const headerLength = Number(response.headers.get("content-length") ?? Number.NaN);
  const reader =
    !signal.aborted &&
    response.status === 200 &&
    !(Number.isFinite(headerLength) && headerLength > maxBytes)
      ? response.body?.getReader()
      : null;
  if (!reader) {
    onAbort?.();
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      if (signal.aborted || (length += next.value.byteLength) > maxBytes) {
        onAbort?.();
        return null;
      }
      chunks.push(next.value);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
  }
  if (signal.aborted) return null;
  let bytes: Uint8Array;
  if (chunks.length === 1) {
    bytes = chunks[0]!;
  } else {
    bytes = new Uint8Array(length);
    for (let i = 0, offset = 0; i < chunks.length; i++) {
      bytes.set(chunks[i]!, offset);
      offset += chunks[i]!.byteLength;
    }
  }
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export interface SelectableSourceHtmlStyle {
  readonly foreground: string;
  readonly selection: string;
  readonly fontSize: number;
  readonly rowHeight: number;
  readonly wordBreak: boolean;
}

// A <pre> would drop a leading newline, so whitespace is preserved on a plain <div>.
export function selectableSourceHtml(contents: string, style: SelectableSourceHtmlStyle): string {
  const text = contents
    .split("\n")
    .map(
      (line, index) =>
        `<span id="L${index + 1}">${line.replace(/[&<>]/g, (char) =>
          char === "&" ? "&amp;" : char === "<" ? "&lt;" : "&gt;",
        )}</span>`,
    )
    .join("\n");
  const wrap = style.wordBreak
    ? "white-space:pre-wrap;overflow-wrap:anywhere"
    : "white-space:pre;width:max-content";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'"><style>html,body{margin:0;background:transparent}div{box-sizing:border-box;padding:8px 12px ${style.rowHeight}px;color:${style.foreground};font-family:monospace;font-size:${style.fontSize}px;line-height:${style.rowHeight / style.fontSize};${wrap}}::selection{background:color-mix(in srgb,${style.selection} 32%,transparent)}</style></head><body><div>${text}</div></body></html>`;
}
