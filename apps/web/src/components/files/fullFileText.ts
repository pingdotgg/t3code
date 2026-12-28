import { type DownloadProgress, trackDownload } from "@t3tools/client-runtime/download-progress";
import { useAtomValue } from "@effect/atom-react";
import { createLegacyTextEncodingDetector } from "@t3tools/shared/filePreview";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useClientSettings } from "~/hooks/useSettings";

import { FULL_TEXT_MAX_BYTES, RENDERED_MAX_LINES } from "./largeTextProtocol";
import { markdownPieces, type MarkdownPiece } from "./markdownPieces";

// A slow download swaps in what has arrived this often, so the reader is not left at 1 MB.
const SWAP_INTERVAL = "1 second";
// Switching back to a recently closed file reuses its text instead of downloading it again.
const RECENT_FILE_TTL_MS = 60_000;

interface Downloaded {
  readonly text: string;
  readonly lines: number;
  readonly cr: boolean;
}

export function countLineBreaks(text: string, prevCr = false): number {
  let lines = 0;
  if (!text.includes("\r")) {
    for (let i = prevCr ? 1 : 0; (i = text.indexOf("\n", i)) !== -1; i++) lines++;
    return lines;
  }
  const breaks = /\r\n?|\n/g;
  if (prevCr && text.startsWith("\n")) breaks.lastIndex = 1;
  while (breaks.test(text)) lines++;
  return lines;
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
export const downloadText = (src: string, publish?: (value: DownloadProgress) => void) =>
  Stream.suspend(() => {
    const meter = publish ? trackDownload(undefined, publish) : undefined;
    let received = 0;
    return HttpClient.get(src).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.map((response) => {
        const encoding = response.headers["content-encoding"];
        const total =
          !encoding || encoding === "identity"
            ? Number(response.headers["content-length"])
            : undefined;
        return response.stream.pipe(
          Stream.tap((chunk) =>
            Effect.sync(() => {
              received += chunk.byteLength;
              meter?.update(received, total);
            }),
          ),
        );
      }),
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
      Stream.ensuring(Effect.sync(() => meter?.stop())),
    );
  });

export const fullFileProgress = Atom.family((_src: string) =>
  Atom.make<DownloadProgress | null>(null),
);

/** `src` is the asset URL with its revision, so a changed file downloads again. */
const fullFileTextAtom = Atom.family((src: string) =>
  connectionAtomRuntime
    .atom((get) => downloadText(src, (progress) => get.set(fullFileProgress(src), progress)))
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

/** The finished text's Markdown pieces, kept as long as its text; parsing 12 MB takes over 100 ms. */
const makeFullFileMarkdownAtom = (math: boolean) =>
  Atom.family((src: string) =>
    Atom.make((get) => {
      const result = get(fullFileTextAtom(src));
      return AsyncResult.isSuccess(result) && !result.waiting && !tooLarge(result.value)
        ? markdownPieces(result.value.text, math)
        : null;
    }).pipe(Atom.setIdleTTL(RECENT_FILE_TTL_MS), Atom.withLabel(`full-file-markdown:${src}`)),
  );
const fullFileMarkdownAtoms = {
  math: makeFullFileMarkdownAtom(true),
  text: makeFullFileMarkdownAtom(false),
};

/** Markdown pieces of the text so far; a finished file is parsed once and kept. */
export function useFullFileMarkdown(src: string, text: string): readonly MarkdownPiece[] {
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const finished = useAtomValue(fullFileMarkdownAtoms[math ? "math" : "text"](src));
  // A parse reads all the text so far, so a download shows more only once it has doubled.
  const [parsed, setParsed] = useState(text);
  const next = text.length >= 2 * parsed.length ? text : parsed;
  if (next !== parsed) setParsed(next);
  return finished ?? markdownPieces(next, math);
}
