import { init, renderToHtml } from "@pierre/words/core";
import wordsWasm from "@pierre/words/wasm";
import { assert, it } from "@effect/vitest";

import {
  insightSource,
  markBlockquoteAlerts,
  mathSourceOffsets,
  utf16Offsets,
  type RenderWords,
} from "./wordsSource.ts";

init(new WebAssembly.Module(wordsWasm));
const decoder = new TextDecoder();
const render: RenderWords = (markdown) =>
  decoder.decode(renderToHtml(markdown, { math: true, incomplete: true, sourcePositions: true }));

it("opens insight blocks and GitHub alerts as apps/web's wordsHast", () => {
  const text = "★ Insight ─────\nInside **it**\n─────\n\nAfter\n\n> [!NOTE]\n> An alert";
  const insight = insightSource(text, render);
  assert.isNotNull(insight);
  assert.strictEqual(
    markBlockquoteAlerts(insight?.html ?? "", insight?.marker ?? null),
    '<blockquote data-alert="insight">\n<p>Inside <strong>it</strong></p>\n</blockquote>\n<p>After</p>\n<blockquote data-alert="note">\n<p>An alert</p>\n</blockquote>\n',
  );
  // An opening inside code, or an alert with more on its line, stays text.
  assert.isNull(insightSource("```\n★ Insight ─────\n```", render));
  const inline = render("> [!TIP] **x**");
  assert.strictEqual(markBlockquoteAlerts(inline, null), inline);
});

it("points formulas in a message with insight blocks at the message's own text", () => {
  const text = "★ Insight ─────\nInside $x^2$ and\n\n$$\ny = 1\n$$\n─────\n\nAfter $z$.";
  const insight = insightSource(text, render);
  const html = mathSourceOffsets(insight?.html ?? "", insight?.toOriginal ?? Number, false);
  const slices = [...html.matchAll(/data-math-start="(\d+)" data-math-end="(\d+)"/g)].map((match) =>
    text.slice(Number(match[1]), Number(match[2])),
  );
  assert.deepStrictEqual(slices, ["$x^2$", "$$\ny = 1\n$$", "$z$"]);
  assert.notInclude(html, "data-sourcepos");
  const plain = "é $x$";
  assert.include(
    mathSourceOffsets(render(plain), utf16Offsets(plain), false),
    'data-math-start="2" data-math-end="5"',
  );
});
