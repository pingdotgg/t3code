import { useAtomValue } from "@effect/atom-react";
import { splitMarkdown, type SplitMarkdown } from "@t3tools/shared/markdownChunks";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "~/connection/runtime";

import { FULL_TEXT_MAX_BYTES, RENDERED_MAX_LINES } from "./largeTextProtocol";

// A slow download swaps in what has arrived this often, so the reader is not left at 1 MB.
const SWAP_INTERVAL = "1 second";
// Switching back to a recently closed file reuses its text instead of downloading it again.
const RECENT_FILE_TTL_MS = 60_000;

interface Downloaded {
  readonly text: string;
  readonly lines: number;
  readonly cr: boolean;
}

interface Decoded {
  readonly decoder: TextDecoder;
  readonly file: Downloaded;
}

// Read as UTF-8 until a byte is not; then as GB18030, as the 1 MB preview read does, while also
// keeping the UTF-8 text with replacement characters in case the bytes are not GB18030 either.
type Decoding =
  | (Decoded & { readonly as: "utf-8"; readonly bom: boolean; readonly tail: Uint8Array })
  | (Decoded & { readonly as: "gb18030"; readonly replaced: Decoded })
  | (Decoded & { readonly as: "replaced" });

export function countLineBreaks(text: string, prevCr = false): number {
  let lines = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 13 || (code === 10 && !prevCr)) lines += 1;
    prevCr = code === 13;
  }
  return lines;
}

const appendText = (file: Downloaded, chunk: string): Downloaded => ({
  text: file.text + chunk,
  lines: file.lines + countLineBreaks(chunk, file.cr),
  cr: chunk ? chunk.endsWith("\r") : file.cr,
});

const EMPTY: Downloaded = { text: "", lines: 1, cr: false };

/** The bytes of a UTF-8 sequence that `bytes` ends partway through. */
function unfinishedUtf8(bytes: Uint8Array): Uint8Array {
  for (let i = bytes.length - 1; i >= Math.max(0, bytes.length - 3); i -= 1) {
    const byte = bytes[i]!;
    if (byte < 0x80) break;
    if (byte >= 0xc0) {
      const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
      return bytes.length - i < length ? bytes.subarray(i) : new Uint8Array();
    }
  }
  return new Uint8Array();
}

const BOM = new Uint8Array([0xef, 0xbb, 0xbf]);

function concat(...parts: ReadonlyArray<Uint8Array>) {
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

const lastBytes = (tail: Uint8Array, bytes: Uint8Array) =>
  bytes.length >= 3 ? bytes.slice(-3) : concat(tail, bytes).slice(-3);

const decodeInto = (state: Decoded, bytes: Uint8Array | undefined): Decoded => ({
  decoder: state.decoder,
  file: appendText(state.file, state.decoder.decode(bytes, { stream: bytes !== undefined })),
});

const startDecoding = (encoding: string, bytes: Uint8Array, stream: boolean): Decoded => {
  const decoder = new TextDecoder(encoding, { fatal: encoding === "gb18030" });
  return { decoder, file: appendText(EMPTY, decoder.decode(bytes, { stream })) };
};

/** Decodes the next bytes, or flushes without them. */
function decodeNext(state: Decoding, bytes?: Uint8Array): Decoding {
  const stream = bytes !== undefined;
  if (state.as === "replaced") return { ...decodeInto(state, bytes), as: "replaced" };
  if (state.as === "gb18030") {
    const replaced = decodeInto(state.replaced, bytes);
    try {
      return { ...decodeInto(state, bytes), as: "gb18030", replaced };
    } catch {
      return { ...replaced, as: "replaced" };
    }
  }
  let text: string;
  try {
    text = state.decoder.decode(bytes, { stream });
  } catch {
    // The text so far was valid UTF-8, so encoding it gives back the bytes it was read from.
    const read = concat(
      state.bom ? BOM : new Uint8Array(),
      new TextEncoder().encode(state.file.text),
      unfinishedUtf8(state.tail),
      bytes ?? new Uint8Array(),
    );
    const replaced = startDecoding("utf-8", read, stream);
    try {
      return { ...startDecoding("gb18030", read, stream), as: "gb18030", replaced };
    } catch {
      return { ...replaced, as: "replaced" };
    }
  }
  // Drops a leading BOM, as the 1 MB preview read does, remembering it for a GB18030 reread.
  const bom = !state.bom && state.file.text === "" && text.startsWith("\uFEFF");
  return {
    as: "utf-8",
    decoder: state.decoder,
    bom: state.bom || bom,
    tail: bytes ? lastBytes(state.tail, bytes) : state.tail,
    file: appendText(state.file, bom ? text.slice(1) : text),
  };
}

// Past either cap the main thread cannot hold or lay the text out.
const tooLarge = (file: Downloaded) =>
  file.lines > RENDERED_MAX_LINES || file.text.length > FULL_TEXT_MAX_BYTES;

/** A file's text so far, at most once per interval, ending at its whole text or past a cap. */
export const downloadText = (src: string) =>
  HttpClient.get(src).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.map((response) => response.stream),
    Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
    Stream.unwrap,
    Stream.mapAccum(
      (): Decoding => ({
        as: "utf-8",
        decoder: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }),
        bom: false,
        tail: new Uint8Array(),
        file: EMPTY,
      }),
      (state, bytes: Uint8Array) => {
        const next = decodeNext(state, bytes);
        return [next, [next.file]];
      },
      { onHalt: (state) => [decodeNext(state).file] },
    ),
    Stream.takeUntil(tooLarge),
    Stream.groupedWithin(Number.MAX_SAFE_INTEGER, SWAP_INTERVAL),
    Stream.map((swaps) => swaps[swaps.length - 1]!),
  );

/** `src` is the asset URL with its revision, so a changed file downloads again. */
const fullFileTextAtom = Atom.family((src: string) =>
  connectionAtomRuntime
    .atom(downloadText(src))
    .pipe(Atom.setIdleTTL(RECENT_FILE_TTL_MS), Atom.withLabel(`full-file-text:${src}`)),
);

export type FullFileText =
  | { readonly text: string; readonly done: boolean }
  | "too-large"
  | "failed";

/** A file past the 1 MB read: the preview at once, then the full file as it downloads. */
export function useFullFileText(src: string, preview: string): FullFileText {
  const result = useAtomValue(fullFileTextAtom(src));
  if (AsyncResult.isFailure(result)) return "failed";
  if (!AsyncResult.isSuccess(result)) return { text: preview, done: false };
  if (tooLarge(result.value)) return "too-large";
  if (!result.waiting) return { text: result.value.text, done: true };
  // Whole lines only, so the last row does not flicker as it fills in; the first swap can still
  // hold less than the preview already shows.
  const raw = result.value.text;
  const text = raw.slice(0, Math.max(raw.lastIndexOf("\n"), raw.lastIndexOf("\r")) + 1);
  return { text: text.length >= preview.length ? text : preview, done: false };
}

/** The finished text's Markdown pieces, kept as long as its text; splitting 12 MB takes 0.5 s. */
const fullFileMarkdownAtom = Atom.family((src: string) =>
  Atom.make((get) => {
    const result = get(fullFileTextAtom(src));
    return AsyncResult.isSuccess(result) && !result.waiting && !tooLarge(result.value)
      ? splitMarkdown(result.value.text)
      : null;
  }).pipe(Atom.setIdleTTL(RECENT_FILE_TTL_MS), Atom.withLabel(`full-file-markdown:${src}`)),
);

/** Markdown pieces of the text so far; a finished file's are split once and kept. */
export function useFullFileMarkdown(src: string, text: string): SplitMarkdown {
  return useAtomValue(fullFileMarkdownAtom(src)) ?? splitMarkdown(text);
}
