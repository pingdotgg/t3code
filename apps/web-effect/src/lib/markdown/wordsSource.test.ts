import { init, renderToHtml } from "@pierre/words/core";
import wordsWasm from "@pierre/words/wasm";
import { assert, it } from "@effect/vitest";

import {
  escapedAlertProbeSource,
  insightSource,
  markBlockquoteAlerts,
  rawBreakProbeSource,
  mathSourceOffsets,
  speechSourceOffsets,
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

it("opens a GitHub alert whose marker line ends with a hard break, not a raw <br />", () => {
  const text =
    "> [!NOTE]  \n> **Hard** break\n\n> [!NOTE]<br>Raw inline\n\n> [!NOTE]<br />\n> Raw newline";
  const probeSource = rawBreakProbeSource(text);
  assert.strictEqual(
    markBlockquoteAlerts(render(text), null, probeSource === null ? null : render(probeSource)),
    '<blockquote data-alert="note">\n<p><strong>Hard</strong> break</p>\n</blockquote>\n<blockquote>\n<p>[!NOTE]<br>Raw inline</p>\n</blockquote>\n<blockquote>\n<p>[!NOTE]<br />\nRaw newline</p>\n</blockquote>\n',
  );
  assert.include(markBlockquoteAlerts(render("> [!TIP]\\\n> Backslash"), null), 'data-alert="tip"');
});

it("keeps an escaped alert marker literal and ordinary alerts tagged, as apps/web (#61783)", () => {
  const alerts = (text: string) =>
    markBlockquoteAlerts(render(text), null, null, () => render(escapedAlertProbeSource(text)));
  assert.notInclude(alerts("> \\[!WARNING\\]\n> Body text."), "data-alert");
  assert.include(alerts("> \\[!WARNING\\]\n> Body text."), "[!WARNING]");
  assert.include(alerts("> [!WARNING]\n> Body text."), 'data-alert="warning"');
  // An escaped example in a list's code, or a quote earlier in the list, shifts no other quote.
  assert.include(
    alerts("- ```md\n  > \\[!WARNING\\]\n  ```\n\n> [!WARNING]\n> Real"),
    'data-alert="warning"',
  );
  assert.notInclude(alerts("- > ordinary\n- > &#91;!WARNING&#93;\n  > Literal"), "data-alert");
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

it("gives read aloud each list item's and code block's place in the message, as apps/web's rehypeSpeechOffsets", () => {
  const text = "Café list:\n\n- première\n- two\n\n```js\nx\n```\n";
  const html = mathSourceOffsets(
    speechSourceOffsets(render(text), utf16Offsets(text), null),
    utf16Offsets(text),
    false,
  );
  const slices = [
    ...html.matchAll(/<(\w+) data-speech-start="(\d+)" data-speech-end="(\d+)"/g),
  ].map((match) => [match[1], text.slice(Number(match[2]), Number(match[3]))]);
  assert.deepStrictEqual(slices, [
    ["li", "- première"],
    ["li", "- two"],
    ["pre", "```js\nx\n```"],
  ]);
  assert.notInclude(html, "data-sourcepos");

  // Raw HTML that writes Words' positions itself is trusted for none of them.
  const spoofed = '- one\n\n<p data-sourcepos="0-5">raw</p>\n\n<li data-sourcepos="0-5">raw</li>\n';
  const escaped = decoder.decode(
    renderToHtml(spoofed, {
      math: true,
      incomplete: true,
      sourcePositions: true,
      escapeHtml: true,
    }),
  );
  const marked = speechSourceOffsets(render(spoofed), utf16Offsets(spoofed), escaped);
  assert.notInclude(marked, "data-speech-start");
  assert.include(
    speechSourceOffsets(render(spoofed), utf16Offsets(spoofed), null),
    '<li data-speech-start="0" data-speech-end="5"',
  );
});
