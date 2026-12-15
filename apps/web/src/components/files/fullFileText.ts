import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_TOKENIZE_MAX_LENGTH } from "@pierre/diffs";
import { createLegacyTextEncodingDetector } from "@t3tools/shared/filePreview";
import { splitMarkdown, type SplitMarkdown } from "@t3tools/shared/markdownChunks";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useClientSettings } from "~/hooks/useSettings";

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

function countLineBreaks(text: string, prevCr = false): number {
  let lines = 0;
  if (!text.includes("\r")) {
    for (let i = prevCr ? 1 : 0; (i = text.indexOf("\n", i)) !== -1; i++) lines++;
    return lines;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 13 || (code === 10 && !prevCr)) lines += 1;
    prevCr = code === 13;
  }
  return lines;
}

// Pierre keeps every token of a highlighted file in memory: a 320k-line log took about 280 MB.
export const HIGHLIGHT_MAX_LINES = DEFAULT_TOKENIZE_MAX_LENGTH;

export function estimatedLines(preview: string, sizeBytes: number): number {
  const lines = 1 + countLineBreaks(preview);
  return (lines / Math.max(1, new TextEncoder().encode(preview).length)) * sizeBytes;
}

export function shouldHighlightFile(estimate: number, lines: number): boolean {
  return estimate <= HIGHLIGHT_MAX_LINES && lines <= HIGHLIGHT_MAX_LINES;
}

// Past either cap the main thread cannot hold or lay the text out.
const tooLarge = (file: Downloaded) =>
  file.lines > RENDERED_MAX_LINES || file.text.length > FULL_TEXT_MAX_BYTES;

const EMPTY: Downloaded = { text: "", lines: 1, cr: false };
const append = (chunk: string, file = EMPTY): Downloaded => ({
  text: file.text + chunk,
  lines: file.lines + countLineBreaks(chunk, file.cr),
  cr: chunk ? chunk.endsWith("\r") : file.cr,
});

function decodeLegacy(chunks: ReadonlyArray<Uint8Array>): string | null {
  const strict = (encoding: string) => {
    const decoder = new TextDecoder(encoding, { fatal: true });
    try {
      const text = chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("");
      return text + decoder.decode();
    } catch {
      return null;
    }
  };
  if (strict("utf-8") !== null) return null;
  const detector = createLegacyTextEncodingDetector();
  for (const chunk of chunks) detector.push(chunk);
  return strict(detector.encoding());
}

// UTF-8 as it arrives, dropping a leading BOM as the 1 MB preview read does. Once the download
// ends, text with replacement characters that reads as GBK or CP949 is swapped for that text.
const decodeText = <E, R>(bytes: Stream.Stream<Uint8Array, E, R>) =>
  Stream.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let replaced = false;
    return bytes.pipe(
      Stream.tap((chunk) => Effect.sync(() => chunks.push(chunk))),
      Stream.decodeText,
      Stream.tap((text) => Effect.sync(() => (replaced ||= text.includes("\uFFFD")))),
      Stream.concat(
        Stream.suspend(() => {
          const whole = replaced ? decodeLegacy(chunks) : null;
          return whole === null ? Stream.empty : Stream.make({ whole });
        }),
      ),
    );
  });

/** A file's text so far, at most once per interval, ending at its whole text or past a cap. */
export const downloadText = (src: string) =>
  HttpClient.get(src).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.map((response) => response.stream),
    Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
    // The asset token is a path segment, which span URL redaction keeps.
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Stream.unwrap,
    decodeText,
    Stream.scan(
      () => EMPTY,
      (file, part) => (typeof part === "string" ? append(part, file) : append(part.whole)),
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
  | { readonly text: string; readonly lines: number; readonly done: boolean }
  | "too-large"
  | "failed";

const previewText = (text: string) => ({ text, lines: 1 + countLineBreaks(text), done: false });

/** A file past the 1 MB read: the preview at once, then the full file as it downloads. */
export function useFullFileText(src: string, preview: string): FullFileText {
  const result = useAtomValue(fullFileTextAtom(src));
  if (AsyncResult.isFailure(result)) return "failed";
  if (!AsyncResult.isSuccess(result)) return previewText(preview);
  if (tooLarge(result.value)) return "too-large";
  const { text: raw, lines } = result.value;
  if (!result.waiting) return { text: raw, lines, done: true };
  // Keep the last line break, so trimming the unfinished row preserves the line count.
  const text = raw.slice(0, Math.max(raw.lastIndexOf("\n"), raw.lastIndexOf("\r")) + 1);
  return text.length >= preview.length ? { text, lines, done: false } : previewText(preview);
}

/** The finished text's Markdown pieces, kept as long as its text; splitting 12 MB takes 0.5 s. */
const makeFullFileMarkdownAtom = (math: boolean) =>
  Atom.family((src: string) =>
    Atom.make((get) => {
      const result = get(fullFileTextAtom(src));
      return AsyncResult.isSuccess(result) && !result.waiting && !tooLarge(result.value)
        ? splitMarkdown(result.value.text, undefined, { math, mathHtmlBlocks: true })
        : null;
    }).pipe(Atom.setIdleTTL(RECENT_FILE_TTL_MS), Atom.withLabel(`full-file-markdown:${src}`)),
  );
const fullFileMarkdownAtoms = {
  math: makeFullFileMarkdownAtom(true),
  text: makeFullFileMarkdownAtom(false),
};

/** Markdown pieces of the text so far; a finished file's are split once and kept. */
export function useFullFileMarkdown(src: string, text: string): SplitMarkdown {
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const atom = fullFileMarkdownAtoms[math ? "math" : "text"](src);
  return useAtomValue(atom) ?? splitMarkdown(text, undefined, { math, mathHtmlBlocks: true });
}
