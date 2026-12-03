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

interface Decoding {
  readonly decoder: TextDecoder;
  // The last bytes read while the file is still UTF-8; null once it is read as GB18030.
  readonly tail: Uint8Array | null;
  readonly file: Downloaded;
}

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

const lastBytes = (tail: Uint8Array, bytes: Uint8Array) => {
  if (bytes.length >= 3) return bytes.slice(-3);
  const joined = new Uint8Array(tail.length + bytes.length);
  joined.set(tail);
  joined.set(bytes, tail.length);
  return joined.slice(-3);
};

/** Decodes the next bytes, or flushes without them; text that is not UTF-8 restarts as GB18030. */
function decodeNext(state: Decoding, bytes?: Uint8Array): Decoding {
  const stream = bytes !== undefined;
  if (state.tail === null)
    return { ...state, file: appendText(state.file, state.decoder.decode(bytes, { stream })) };
  try {
    const text = state.decoder.decode(bytes, { stream });
    return {
      decoder: state.decoder,
      tail: bytes ? lastBytes(state.tail, bytes) : state.tail,
      file: appendText(state.file, text),
    };
  } catch {
    // As in the 1 MB preview read. The text so far was valid UTF-8, so encoding it gives its bytes.
    const read = new TextEncoder().encode(state.file.text);
    const pending = unfinishedUtf8(state.tail);
    const rest = bytes ?? new Uint8Array();
    const all = new Uint8Array(read.length + pending.length + rest.length);
    all.set(read);
    all.set(pending, read.length);
    all.set(rest, read.length + pending.length);
    const decoder = new TextDecoder("gb18030");
    return { decoder, tail: null, file: appendText(EMPTY, decoder.decode(all, { stream })) };
  }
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
    // Drops a leading BOM, as the 1 MB preview read does.
    Stream.mapAccum(
      (): Decoding => ({
        decoder: new TextDecoder("utf-8", { fatal: true }),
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
