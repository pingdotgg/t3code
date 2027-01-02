import { expect, it } from "vite-plus/test";

import { renderWordsHtml } from "../wordsMarkdown.ts";

// The reply as the chat draws it, without the source offsets that differ between spellings.
const drawn = (markdown: string) => {
  const root = document.createElement("div");
  root.innerHTML = renderWordsHtml(markdown);
  for (const element of root.querySelectorAll("[data-sourcepos], [data-speech-start]")) {
    for (const name of element.getAttributeNames()) {
      if (name.startsWith("data-")) element.removeAttribute(name);
    }
  }
  return root.innerHTML;
};

it.each([
  ["<h2>Install</h3>\n\nRun the script.", "<h2>Install</h2>\n\nRun the script."],
  [
    '<div><h1 align="center">Project</h2>\n<p>Fast notes.</p></div>',
    '<div><h1 align="center">Project</h1>\n<p>Fast notes.</p></div>',
  ],
  [
    "<h1>Project<h2>Install</h2>\n\nRun the script.",
    "<h1>Project</h1><h2>Install</h2>\n\nRun the script.",
  ],
  [
    '<div><h2 align="center">Notes<h3>Fast</h3></div>\n\nBody.',
    '<div><h2 align="center">Notes</h2><h3>Fast</h3></div>\n\nBody.',
  ],
  [
    "<p align=center><img src=https://img.shields.io/badge/ci-passing-green?style=flat alt=CI></p>",
    '<p align="center"><img src="https://img.shields.io/badge/ci-passing-green?style=flat" alt="CI"></p>',
  ],
  [
    "<div><a href=https://example.com/runs?status=failed>Failed runs</a></div>",
    '<div><a href="https://example.com/runs?status=failed">Failed runs</a></div>',
  ],
  [
    '<p align="center">\n<img src="https://x.dev/logo.png" width="120" / >\n</p>',
    '<p align="center">\n<img src="https://x.dev/logo.png" width="120">\n</p>',
  ],
  [
    '<p align="center"><img src="https://x.dev/logo.png"width="120"></p>',
    '<p align="center"><img src="https://x.dev/logo.png" width="120"></p>',
  ],
  ["<dl><dt>T1<dd>D1<dt>T2<dd>D2</dl>", "<dl><dt>T1</dt><dd>D1</dd><dt>T2</dt><dd>D2</dd></dl>"],
  [
    "<dl><dt>Outer<dd><dl><dt>Inner<dd>InnerDef</dl><dt>Next<dd>NextDef</dl>",
    "<dl><dt>Outer</dt><dd><dl><dt>Inner</dt><dd>InnerDef</dd></dl></dd><dt>Next</dt><dd>NextDef</dd></dl>",
  ],
  [
    '<SVG width="16"><circle r="4"/></SVG> Status\n\n- [x] done\n- [ ] open\n\n<ul><li>one<li>two</ul>',
    '<svg width="16"><circle r="4"/></svg> Status\n\n- [x] done\n- [ ] open\n\n<ul><li>one<li>two</ul>',
  ],
  [
    '<p align="center"><Svg height="20"></Svg></p>\n\n<table><tr><td>a<td>b<tr><td>c<td>d</table>',
    '<p align="center"><svg height="20"></svg></p>\n\n<table><tr><td>a<td>b<tr><td>c<td>d</table>',
  ],
  [
    "<table><tr><td>a<td>b<tr><td>c<td>d</table>",
    "<table><tbody><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></tbody></table>",
  ],
  [
    "<table><tr><th>Name<th>Role<tr><td><table><tr><td>x<td>y</table><td>Lead</table>",
    "<table><tbody><tr><th>Name</th><th>Role</th></tr><tr><td><table><tbody><tr><td>x</td><td>y</td></tr></tbody></table></td><td>Lead</td></tr></tbody></table>",
  ],
  [
    "<table><thead><tr><th>a<th>b<tbody><tr><td>1<td>2<tfoot><tr><td>3<td>4</table>",
    "<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody><tfoot><tr><td>3</td><td>4</td></tr></tfoot></table>",
  ],
  ["<ruby>漢<rp>(<rt>kan<rp>)</ruby>", "<ruby>漢<rp>(</rp><rt>kan</rt><rp>)</rp></ruby>"],
  [
    "<ruby>東<rt>とう<rb>京<rt>きょう</ruby>",
    "<ruby>東<rt>とう</rt><rb>京</rb><rt>きょう</rt></ruby>",
  ],
])("reads the raw HTML %j as an HTML parser does", (markdown, closed) => {
  expect(drawn(markdown)).toBe(drawn(closed));
  expect(drawn(markdown)).not.toContain("&lt;");
});

it.each([
  ["See [docs]() now.", "<p>See <span>docs</span> now.</p>\n"],
  ["See [docs](<>) now.", "<p>See <span>docs</span> now.</p>\n"],
  [
    "See [app](vscode://x/y) and [site](https://x.dev).",
    '<p>See <span>app</span> and <a href="https://x.dev">site</a>.</p>\n',
  ],
])("shows the link %j it cannot open as text, as apps/web", (markdown, html) => {
  expect(drawn(markdown)).toBe(html);
});
