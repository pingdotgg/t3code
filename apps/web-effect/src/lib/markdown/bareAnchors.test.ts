import { assert, it } from "@effect/vitest";

import { preserveBareAnchorPlaceholders } from "./bareAnchors.ts";

it("keeps bare anchor placeholders that never close as text, as apps/web's wordsHast", () => {
  // Words' HTML for each Markdown source.
  for (const [html, expected] of [
    ["<p>From <A> to <A> keeps /tmp/a.ts</p>\n", "<p>From &lt;A> to &lt;A> keeps /tmp/a.ts</p>\n"],
    ["<p>a <A> b</p>\n", "<p>a &lt;A> b</p>\n"],
    ['<p><a>x <a href="u">y</a></p>\n', '<p>&lt;a>x <a href="u">y</a></p>\n'],
    ["<p>x <a>y</a> z</p>\n", "<p>x <a>y</a> z</p>\n"],
    ['<p><a href="u">x <a>y</a> z</a></p>\n', '<p><a href="u">x <a>y</a> z</a></p>\n'],
    ['<p><a href="javascript:x">bad</a></p>\n', '<p><a href="javascript:x">bad</a></p>\n'],
  ] as const) {
    assert.strictEqual(preserveBareAnchorPlaceholders(html), expected);
  }
});
