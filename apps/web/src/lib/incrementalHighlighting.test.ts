import { toHtml } from "hast-util-to-html";
import { disposeHighlighter, getSharedHighlighter } from "@pierre/diffs";
import * as highlights from "@pierre/highlights";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { createIncrementalHighlightedDocument } from "./incrementalHighlighting";

const samples = {
  typescript: "/* multi\nline comment */\nconst x = `template\n${1 + 2}`;\nconst re = /abc/;\n",
  python: '#!/usr/bin/python\nx = """multi\nline"""\nprint(x)\n',
  bash: "#!/bin/bash\ncat <<EOF\nhello\nEOF\necho hi\n",
  html: "<script>\nconst x = 1;\n</script>\n<style>\np {color:red;}\n</style>\n",
  markdown: "# heading\n\n```ts\nconst a = 1;\n```\n\ntext\n",
  rust: 'fn main() {\n let x = r#"multi\nline"#;\n}\n',
  tsx: 'const element = <div\n className="x">\n{value}\n</div>;\n',
  json: '{\n "value": [1,\n 2, 3]\n}\n',
  yaml: "key: |\n  multiline\n  value\nnext: true\n",
  css: '/* comment\n continued */\np::before {\n content: "text";\n}\n',
  sql: "SELECT 'multi\nline'\nFROM table_name;\n",
} as const;

const highlighterOptions = {
  langs: Object.keys(samples) as Array<keyof typeof samples>,
  themes: ["pierre-dark", "pierre-light"],
};

describe.each(["shiki-wasm", "highlights"] as const)(
  "incremental code highlighting (%s)",
  (engine) => {
    beforeAll(() => disposeHighlighter());
    afterAll(() => disposeHighlighter());
    it.each(Object.entries(samples))(
      "matches full HTML at every streaming prefix in %s",
      async (language, code) => {
        const highlighter = await getSharedHighlighter({
          ...highlighterOptions,
          preferredHighlighter: engine,
        });
        const modules = engine === "highlights" ? [null, highlights] : [null];
        for (const [theme, live] of modules.flatMap((module) =>
          (["pierre-dark", "pierre-light"] as const).map((name) => [name, module] as const),
        )) {
          const highlight = createIncrementalHighlightedDocument(
            highlighter,
            language,
            theme,
            live,
          );
          for (let end = 0; end <= code.length; end++) {
            const text = code.slice(0, end);
            expect(toHtml(highlight(text)), `${theme}, prefix ${end}`).toBe(
              highlighter.codeToHtml(text, { lang: language, theme }),
            );
          }
          highlight.dispose();
          // A streaming fence ends its open line with a newline, as the chat's markdown does.
          const fenced = createIncrementalHighlightedDocument(highlighter, language, theme, live);
          let previousLines: unknown[] = [];
          for (let end = 0; end <= code.length; end++) {
            const text = code.slice(0, end).replace(/(?<!\n)$/, "\n");
            const document = fenced(text);
            expect(toHtml(document), `${theme}, fenced prefix ${end}`).toBe(
              highlighter.codeToHtml(text, { lang: language, theme }),
            );
            const pre = document.children[0];
            const codeElement = pre?.type === "element" ? pre.children[0] : undefined;
            const lines =
              codeElement?.type === "element"
                ? codeElement.children.filter((node) => node.type === "element")
                : [];
            expect(lines).toHaveLength(text.split("\n").length);
            // Everything before the open line and the empty line after it stays the same node.
            for (let index = 0; index < previousLines.length - 2; index++) {
              expect(lines[index], `${theme}, fenced prefix ${end}, line ${index}`).toBe(
                previousLines[index],
              );
            }
            previousLines = lines;
          }
          fenced.dispose();
        }
      },
    );

    it("resets after edits and truncation, including edits to a completed line", async () => {
      const highlighter = await getSharedHighlighter({
        ...highlighterOptions,
        preferredHighlighter: engine,
      });
      for (const live of engine === "highlights" ? [null, highlights] : [null]) {
        const highlight = createIncrementalHighlightedDocument(
          highlighter,
          "typescript",
          "pierre-dark",
          live,
        );
        const inputs = [
          "/* open\ncomment\n",
          "/* open\ncomment\n*/\nconst x = 1;",
          "const edited = 2;\nconst x = 1;",
          "const edited = 2;\nconst x = 10;",
          "const edited = 2;\n",
          "",
          "\n\n\nconst fresh = true;\n",
          "\n\n\nconst fresh = true;\n\n\n",
          "\n\n\nconst fresh = true;\n\n\nconst s = '😀 é",
          "\n\n\nconst fresh = true;\n\n\nconst s = '😀 é';\n",
          "\n\n\nconst fresh = true;\n\n\nconst s = '😀 é';\n",
          "const s = '😀';\r\n",
          "const s = '😀';\n",
        ];
        for (const text of inputs) {
          expect(toHtml(highlight(text)), JSON.stringify(text)).toBe(
            highlighter.codeToHtml(text, { lang: "typescript", theme: "pierre-dark" }),
          );
        }
        highlight.dispose();
      }
    });

    // MarkdownCodeBlock creates the document outside its plain-text fallback.
    it("creates a document for a language the highlighter has not loaded", async () => {
      const highlighter = await getSharedHighlighter({
        ...highlighterOptions,
        preferredHighlighter: engine,
      });
      expect(() =>
        createIncrementalHighlightedDocument(highlighter, "cobol", "pierre-dark").dispose(),
      ).not.toThrow();
    });
  },
);

// Rebuilding the lexer copies the whole fence into a fresh Wasm instance on every chunk.
it("edits the open line of a streaming fence without rebuilding the lexer", async () => {
  const highlighter = await getSharedHighlighter({
    ...highlighterOptions,
    preferredHighlighter: "highlights",
  });
  const code = samples.typescript.repeat(40);
  const reset = vi.spyOn(highlights.LiveTokenizer.prototype, "reset");
  const lineTokens = vi.spyOn(highlights.LiveTokenizer.prototype, "getLineTokens");
  const dispose = vi.spyOn(highlights.LiveTokenizer.prototype, "dispose");
  const fenced = createIncrementalHighlightedDocument(
    highlighter,
    "typescript",
    "pierre-dark",
    highlights,
  );
  let updates = 0;
  for (let end = 1; end <= code.length; end += 7) {
    fenced(code.slice(0, end).replace(/(?<!\n)$/, "\n"));
    updates++;
  }
  expect(reset).not.toHaveBeenCalled();
  // Each update re-tokenizes only the open line, any lines the chunk completed, and the empty one.
  expect(lineTokens.mock.calls.length).toBeLessThan(updates * 4);
  expect(fenced(code)).toBe(fenced(code));
  fenced.dispose();
  expect(dispose).toHaveBeenCalledTimes(1);
  vi.restoreAllMocks();
});
