import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

import { MarkdownLinkContext } from "./ChatMarkdownMedia";
import { MarkdownExternalLinkContent } from "./MarkdownExternalLink";

it.each(["plain", "formatted"] as const)(
  "keeps %s long links bounded in the DOM without losing text or wrapping",
  async (kind) => {
    const link = (url: string) => (
      <div className="chat-markdown w-64">
        <table>
          <tbody>
            <tr>
              <td>
                <a href={url}>
                  <MarkdownLinkContext value>
                    <MarkdownExternalLinkContent
                      host="github.com"
                      plainText={kind === "plain" ? url : null}
                    >
                      {url}
                      {kind === "formatted" ? <strong> details</strong> : null}
                    </MarkdownExternalLinkContent>
                  </MarkdownLinkContext>
                </a>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    );
    const url = (length: number) => `https://github.com/search?q=${"a".repeat(length)}`;
    await using screen = await render(link(url(128)));
    const initialElementCount = screen.container.querySelectorAll("a *").length;

    const longUrl = url(16_000);
    await screen.rerender(link(longUrl));
    await vi.waitFor(() => {
      const anchor = screen.container.querySelector("a")!;
      const table = screen.container.querySelector("table")!;
      expect(anchor.getAttribute("href")).toBe(longUrl);
      expect(anchor.textContent).toBe(longUrl + (kind === "formatted" ? " details" : ""));
      expect(anchor.querySelectorAll("*")).toHaveLength(initialElementCount);
      if (kind === "formatted")
        expect(anchor.querySelector("strong")?.textContent).toBe(" details");
      expect(table.scrollWidth).toBeLessThanOrEqual(
        screen.container.firstElementChild!.clientWidth,
      );
    });
  },
);

it("keeps slash-heavy long links bounded in the DOM while still wrapping in narrow tables", async () => {
  const link = (url: string) => (
    <div className="chat-markdown w-64">
      <table>
        <tbody>
          <tr>
            <td>
              <a href={url}>
                <MarkdownExternalLinkContent host="github.com" plainText={url}>
                  {url}
                </MarkdownExternalLinkContent>
              </a>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
  const url = (segments: number) => `https://github.com/${"a/".repeat(segments)}end`;
  await using screen = await render(link(url(128)));
  const initialElementCount = screen.container.querySelectorAll("a *").length;

  const longUrl = url(8_000);
  await screen.rerender(link(longUrl));
  await vi.waitFor(() => {
    const anchor = screen.container.querySelector("a")!;
    const table = screen.container.querySelector("table")!;
    expect(anchor.textContent).toBe(longUrl);
    expect(anchor.querySelectorAll("*")).toHaveLength(initialElementCount);
    expect(table.scrollWidth).toBeLessThanOrEqual(screen.container.firstElementChild!.clientWidth);
  });
});

it("wraps long slash-separated links after / instead of dropping the whole link onto the next line", async () => {
  const url = "https://linear.app/acme/issue/APP-4200";
  await using screen = await render(
    <div className="chat-markdown w-[560px] text-sm">
      <p>
        {"Duplicate findings keep the earlier fingerprint, APP-4200 ("}
        <a href={url}>
          <MarkdownExternalLinkContent host="linear.app" plainText={url}>
            {url}
          </MarkdownExternalLinkContent>
        </a>
        {"), which replies on the open thread."}
      </p>
    </div>,
  );

  const paragraph = screen.container.querySelector("p")!;
  const anchor = screen.container.querySelector("a")!;
  const prefixNode = paragraph.firstChild!;
  const prefixRange = document.createRange();
  prefixRange.selectNodeContents(prefixNode);
  const prefixLastLineTop = Array.from(prefixRange.getClientRects()).at(-1)!.top;

  const anchorRects = Array.from(anchor.getClientRects()).filter((rect) => rect.width > 0);
  const anchorLines = new Set(anchorRects.map((rect) => Math.round(rect.top)));
  expect(anchorLines.size).toBe(2);
  expect(Math.abs(anchorRects[0]!.top - prefixLastLineTop)).toBeLessThan(6);
  expect(anchor.textContent).toBe(url);

  const paragraphBox = paragraph.getBoundingClientRect();
  const wordRange = document.createRange();
  wordRange.setStart(prefixNode, 0);
  wordRange.setEnd(prefixNode, 1);
  const wordBox = wordRange.getBoundingClientRect();
  window.getSelection()?.removeAllRanges();
  await userEvent.tripleClick(paragraph, {
    position: {
      x: wordBox.left - paragraphBox.left + wordBox.width / 2,
      y: wordBox.top - paragraphBox.top + wordBox.height / 2,
    },
  });
  expect(window.getSelection()?.toString().trim()).toBe(paragraph.textContent?.trim());
});

function textNodeRange(root: Node, target: string): Range {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const offset = node.textContent?.indexOf(target) ?? -1;
    if (offset >= 0) {
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + target.length);
      return range;
    }
  }
  throw new Error(`Text "${target}" not found`);
}

it("keeps protocol slashes attached to the host and skips trailing or short-label slashes", async () => {
  const url = "https://linear.app/acme/issue/APP-4200";
  await using screen = await render(
    <div className="chat-markdown text-sm">
      <p data-testid="protocol">
        {"Duplicate findings keep the earlier fingerprint, APP-4200 ("}
        <a href={url}>
          <MarkdownExternalLinkContent host="linear.app" plainText={url}>
            {url}
          </MarkdownExternalLinkContent>
        </a>
        {")"}
      </p>
      <p data-testid="protocol-relative">
        <a href="https://example.com/team/docs">
          <MarkdownExternalLinkContent host="example.com" plainText="//example.com/team/docs">
            {"//example.com/team/docs"}
          </MarkdownExternalLinkContent>
        </a>
      </p>
      <p data-testid="trailing">
        <a href="https://example.com/">
          <MarkdownExternalLinkContent host="example.com" plainText="https://example.com/">
            https://example.com/
          </MarkdownExternalLinkContent>
        </a>
      </p>
      <p data-testid="trailing-double">
        <a href="https://example.com//">
          <MarkdownExternalLinkContent host="example.com" plainText="https://example.com//">
            https://example.com//
          </MarkdownExternalLinkContent>
        </a>
      </p>
      <p data-testid="trailing-triple">
        <a href="https://example.com///">
          <MarkdownExternalLinkContent host="example.com" plainText="https://example.com///">
            https://example.com///
          </MarkdownExternalLinkContent>
        </a>
      </p>
      <p data-testid="short">
        <a href="https://github.com/foo/bar">
          <MarkdownExternalLinkContent host="github.com" plainText="foo/bar">
            foo/bar
          </MarkdownExternalLinkContent>
        </a>
      </p>
      <p data-testid="single-char-prefix">
        <a href="https://github.com/x/aVeryLongRepositoryName">
          <MarkdownExternalLinkContent host="github.com" plainText="x/aVeryLongRepositoryName">
            x/aVeryLongRepositoryName
          </MarkdownExternalLinkContent>
        </a>
      </p>
      <p data-testid="embedded">
        <a href={url}>
          <MarkdownExternalLinkContent host="linear.app" plainText={`See ${url}`}>
            {`See ${url}`}
          </MarkdownExternalLinkContent>
        </a>
      </p>
    </div>,
  );

  // Size the container so prefix + "https://" fits on line 1, while prefix + "https://linear.app/" does not.
  const protocolParagraph = screen.container.querySelector<HTMLElement>(
    '[data-testid="protocol"]',
  )!;
  const protocolAnchor = protocolParagraph.querySelector("a")!;
  const prefixRect = textNodeRange(
    protocolParagraph,
    "Duplicate findings keep the earlier fingerprint, APP-4200 (",
  ).getBoundingClientRect();
  const schemeRect = textNodeRange(protocolAnchor, "https://").getBoundingClientRect();
  const hostRect = textNodeRange(protocolAnchor, "linear.app/").getBoundingClientRect();
  const protocolWrapper = screen.container.firstElementChild as HTMLElement;
  protocolWrapper.style.width = `${Math.floor(schemeRect.right - prefixRect.left + hostRect.width / 2)}px`;

  const wrappedPrefixRect = textNodeRange(
    protocolParagraph,
    "Duplicate findings keep the earlier fingerprint, APP-4200 (",
  ).getBoundingClientRect();
  const wrappedSchemeRect = textNodeRange(protocolAnchor, "https://").getBoundingClientRect();
  const wrappedHostRect = textNodeRange(protocolAnchor, "linear.app/").getBoundingClientRect();
  expect(wrappedSchemeRect.top).toBeGreaterThan(wrappedPrefixRect.top + 6);
  expect(Math.abs(wrappedSchemeRect.top - wrappedHostRect.top)).toBeLessThan(6);

  const relativeWbrs = Array.from(
    screen.container.querySelectorAll('[data-testid="protocol-relative"] wbr'),
  );
  expect(relativeWbrs.map((node) => node.previousSibling?.textContent)).toEqual([
    "example.com/",
    "team/",
  ]);

  expect(screen.container.querySelectorAll('[data-testid="trailing"] wbr')).toHaveLength(0);
  expect(screen.container.querySelectorAll('[data-testid="trailing-double"] wbr')).toHaveLength(0);
  expect(screen.container.querySelectorAll('[data-testid="trailing-triple"] wbr')).toHaveLength(0);
  expect(screen.container.querySelectorAll('[data-testid="short"] wbr')).toHaveLength(0);

  const singleCharWbrs = Array.from(
    screen.container.querySelectorAll('[data-testid="single-char-prefix"] wbr'),
  );
  expect(singleCharWbrs.map((node) => node.previousSibling?.textContent)).toEqual(["/"]);

  // Embedded "https://" inside a multi-word label breaks after the host and path segments, not "://".
  const embeddedWbrs = Array.from(
    screen.container.querySelectorAll('[data-testid="embedded"] wbr'),
  );
  expect(embeddedWbrs.map((node) => node.previousSibling?.textContent)).toEqual([
    "https://linear.app/",
    "acme/",
    "issue/",
  ]);
});

it("adds bounded slash break points to formatted link labels without losing markup", async () => {
  await using screen = await render(
    <div className="chat-markdown text-sm">
      <p data-testid="leading-string">
        <a href="https://example.com/team/docs">
          <MarkdownLinkContext value>
            <MarkdownExternalLinkContent host="example.com" plainText={null}>
              {"https://example.com/team/docs "}
              <strong>details</strong>
            </MarkdownExternalLinkContent>
          </MarkdownLinkContext>
        </a>
      </p>
      <p data-testid="wrapped-strong">
        <a href="https://example.com/team/docs">
          <MarkdownLinkContext value>
            <MarkdownExternalLinkContent host="example.com" plainText={null}>
              <strong>{"https://example.com/team/docs"}</strong>
            </MarkdownExternalLinkContent>
          </MarkdownLinkContext>
        </a>
      </p>
      <p data-testid="split-around-strong">
        <a href="https://example.com/team/docs">
          <MarkdownLinkContext value>
            <MarkdownExternalLinkContent host="example.com" plainText={null}>
              {"https://example.com/"}
              <strong>team</strong>
              {"/docs"}
            </MarkdownExternalLinkContent>
          </MarkdownLinkContext>
        </a>
      </p>
      <p data-testid="bounded-formatted">
        <a href="https://example.com/">
          <MarkdownLinkContext value>
            <MarkdownExternalLinkContent host="example.com" plainText={null}>
              <strong>{`https://example.com/${"a/".repeat(200)}one`}</strong>
              <em>{` https://example.com/${"b/".repeat(200)}two`}</em>
            </MarkdownExternalLinkContent>
          </MarkdownLinkContext>
        </a>
      </p>
    </div>,
  );

  const leadingWbrs = Array.from(
    screen.container.querySelectorAll('[data-testid="leading-string"] wbr'),
  );
  expect(leadingWbrs.map((node) => node.previousSibling?.textContent)).toEqual([
    "example.com/",
    "team/",
  ]);
  expect(screen.container.querySelector('[data-testid="leading-string"] strong')?.textContent).toBe(
    "details",
  );

  const strongWbrs = Array.from(
    screen.container.querySelectorAll('[data-testid="wrapped-strong"] strong wbr'),
  );
  expect(strongWbrs.map((node) => node.previousSibling?.textContent)).toEqual([
    "https://example.com/",
    "team/",
  ]);

  const splitWbrs = Array.from(
    screen.container.querySelectorAll('[data-testid="split-around-strong"] wbr'),
  );
  expect(splitWbrs.map((node) => node.previousSibling?.textContent)).toEqual(["example.com/", "/"]);
  expect(
    screen.container.querySelector('[data-testid="split-around-strong"] strong')?.textContent,
  ).toBe("team");

  expect(
    screen.container.querySelectorAll('[data-testid="bounded-formatted"] wbr').length,
  ).toBeLessThanOrEqual(64);
});
