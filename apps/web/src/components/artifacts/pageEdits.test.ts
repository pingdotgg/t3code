import { describe, expect, it } from "vite-plus/test";

import { applyPageEdits, editablePage } from "./pageEdits";

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head><title>Offer</title><style>h1 { color: red }</style></head>
<body>
  <!-- kept -->
  <h1 class=big>Spring   sale</h1>
  <p>Save <b>20%</b> on <a href="/x">windows</a>.
  <ul><li>First<li>Second</ul>
  <div><p>Inside</p></div>
  <button onclick="go()">Buy</button>
  <script>document.body.append("Added later")</script>
</body>
</html>
`;

/** The numbers the frame would report, read back from the marked page. */
const idOf = (page: string, tag: string, index = 0) =>
  Number([...page.matchAll(new RegExp(`<${tag} data-t4-edit="(\\d+)"`, "g"))][index]?.[1]);

describe("page edits", () => {
  it("changes only the text that was edited", () => {
    const page = editablePage(PAGE);
    const edited = applyPageEdits(PAGE, [
      { id: idOf(page, "h1"), html: "Summer sale" },
      { id: idOf(page, "li"), html: "Uno" },
    ]);
    expect(edited).toBe(
      PAGE.replace("Spring   sale", "Summer sale").replace("<li>First", "<li>Uno"),
    );
  });

  it("edits a line as a whole, with its bold and links", () => {
    const page = editablePage(PAGE);
    expect(page).not.toMatch(/<(?:b|a) data-t4-edit/);
    const edited = applyPageEdits(PAGE, [
      { id: idOf(page, "p"), html: 'Save <b>30%</b> on <a href="/x">doors</a>.' },
    ]);
    expect(edited).toContain('<p>Save <b>30%</b> on <a href="/x">doors</a>.<ul><li>First');
  });

  it("leaves scripts, styles and containers without text alone", () => {
    const page = editablePage(PAGE);
    expect(page).not.toMatch(/<(?:style|title|div|ul|script|html|body) data-t4-edit/);
    expect(page).toContain(`document.body.append("Added later")`);
    expect(page.indexOf("data-t4-bridge")).toBeLessThan(page.indexOf("<title>"));
  });

  it("saves the page unchanged when nothing was edited or an edit names no element", () => {
    expect(applyPageEdits(PAGE, [])).toBe(PAGE);
    expect(applyPageEdits(PAGE, [{ id: 999, html: "x" }])).toBe(PAGE);
  });

  it("handles a fragment without html, head or doctype", () => {
    const fragment = "<h2>Hello</h2>";
    const page = editablePage(fragment);
    expect(page.startsWith("<script data-t4-bridge>")).toBe(true);
    expect(applyPageEdits(fragment, [{ id: 0, html: "Hi" }])).toBe("<h2>Hi</h2>");
  });
});
