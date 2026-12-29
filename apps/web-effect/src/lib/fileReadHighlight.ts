import type { DiffsStreamTokenizer, ThemedToken } from "@pierre/diffs";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  DIFF_THEMES,
  diffThemesFor,
  loadDiffs,
  onThemeSyntaxChange,
  PREFERRED_HIGHLIGHTER,
} from "./pierreDiff.ts";

export const FILE_READ_CHUNK_SIZE = 24;

type Diffs = Effect.Success<typeof loadDiffs>;

/**
 * apps/web useFileReadHighlighting: colours a file read's `[data-file-read-line]` codes a chunk at
 * a time, each `[data-file-read-chunk-end]` chunk once it scrolls into the viewport it is mounted
 * on. A line whose tokens don't spell its text stays plain.
 */
export const MountFileReadHighlight = Mount.make(
  "FileReadHighlight",
  { args: { path: Schema.String, appearance: Schema.Literals(["dark", "light"]) } },
  (node: HTMLElement, initial, changes) =>
    Effect.scoped(
      Effect.gen(function* () {
        const diffs = yield* loadDiffs;
        let latest = initial;
        let drawnTheme = "";
        let stop = () => {};
        yield* Effect.addFinalizer(() => Effect.sync(() => stop()));
        const draw = (args: typeof initial) => {
          stop();
          latest = args;
          drawnTheme = diffThemesFor(diffs, args.appearance).name;
          stop = highlightLines(diffs, node, args.path, drawnTheme);
        };
        draw(initial);
        yield* onThemeSyntaxChange(() => {
          if (diffThemesFor(diffs, latest.appearance).name !== drawnTheme) draw(latest);
        });
        yield* Stream.runForEach(changes, (args) => Effect.sync(() => draw(args)));
        return Component.noop;
      }),
    ),
);

function paint(code: Element, tokens: ReadonlyArray<ThemedToken>) {
  // A blank line keeps the break that copying needs.
  if (tokens.every((token) => token.content === "")) return;
  code.replaceChildren(
    ...tokens.map((token) => {
      const span = code.ownerDocument.createElement("span");
      if (token.color) span.style.color = token.color;
      span.textContent = token.content;
      return span;
    }),
  );
}

function highlightLines(diffs: Diffs, root: HTMLElement, path: string, theme: string) {
  const language = diffs.getFiletypeFromFileName(path);
  if (language === "text" || typeof IntersectionObserver === "undefined") return () => {};
  const codes = Array.from(root.querySelectorAll("[data-file-read-line]"));
  const source = codes.map((code) => code.textContent ?? "");
  codes.forEach((code, index) => {
    const text = source[index] ?? "";
    if (text !== "" && code.firstElementChild !== null) code.textContent = text;
  });

  let lineCount = 0;
  let requestedLineCount = Math.min(FILE_READ_CHUNK_SIZE, source.length);
  let frame: number | undefined;
  let tokenizer: DiffsStreamTokenizer | undefined;
  let stopped = false;
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const end = Number(entry.target.getAttribute("data-file-read-chunk-end"));
        requestedLineCount = Math.max(requestedLineCount, end);
        observer.unobserve(entry.target);
      }
      schedule();
    },
    { root },
  );

  function stop() {
    if (stopped) return;
    stopped = true;
    if (frame !== undefined) cancelAnimationFrame(frame);
    observer.disconnect();
    tokenizer?.dispose();
  }

  function schedule() {
    const active = tokenizer;
    if (stopped || !active || frame !== undefined || lineCount >= requestedLineCount) return;
    frame = requestAnimationFrame(() => {
      void highlightChunk(active);
    });
  }

  async function highlightChunk(active: DiffsStreamTokenizer) {
    const start = lineCount;
    const end = Math.min(start + FILE_READ_CHUNK_SIZE, requestedLineCount);
    try {
      // Ending each batch with a newline gives stable lines while keeping the lexer's state.
      const update = await active.enqueue(source.slice(start, end).join("\n") + "\n");
      if (stopped) return;
      let index = start;
      let line: ThemedToken[] = [];
      for (const token of update.stable) {
        if (token.content !== "\n") {
          line.push(token);
          continue;
        }
        const code = codes[index];
        if (code && line.map((part) => part.content).join("") === source[index]) paint(code, line);
        index += 1;
        line = [];
      }
      if (index !== end) {
        stop();
        return;
      }
      lineCount = end;
      if (end === source.length) {
        stop();
        return;
      }
    } catch {
      stop();
      return;
    }
    frame = undefined;
    schedule();
  }

  for (const chunk of root.querySelectorAll("[data-file-read-chunk-end]")) observer.observe(chunk);
  diffs
    .getSharedHighlighter({
      themes: [DIFF_THEMES.dark, DIFF_THEMES.light, theme],
      langs: [language],
      preferredHighlighter: PREFERRED_HIGHLIGHTER,
    })
    .then((highlighter) => {
      if (stopped) return;
      tokenizer = highlighter.createStreamTokenizer({
        lang: language,
        theme,
        tokenizeMaxLineLength: 1_000,
      });
      schedule();
    })
    .catch(stop);
  return stop;
}
