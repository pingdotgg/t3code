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
                  <MarkdownExternalLinkContent
                    host="github.com"
                    plainText={kind === "plain" ? url : null}
                  >
                    <MarkdownLinkContext value>
                      {url}
                      {kind === "formatted" ? <strong> details</strong> : null}
                    </MarkdownLinkContext>
                  </MarkdownExternalLinkContent>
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
  const url = "https://linear.app/stashgg/issue/STORE-6060";
  await using screen = await render(
    <div className="chat-markdown w-[560px] text-sm">
      <p>
        {"B is never posted: this is phase 3's job, STORE-6060 ("}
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

it("keeps protocol slashes attached to the host and skips trailing or short-label slashes", async () => {
  await using screen = await render(
    <div className="chat-markdown w-[460px] text-sm">
      <p data-testid="protocol">
        {"B is never posted: this is phase 3's job, STORE-6060 ("}
        <a href="https://linear.app/stashgg/issue/STORE-6060">
          <MarkdownExternalLinkContent
            host="linear.app"
            plainText="https://linear.app/stashgg/issue/STORE-6060"
          >
            https://linear.app/stashgg/issue/STORE-6060
          </MarkdownExternalLinkContent>
        </a>
        {")"}
      </p>
      <p data-testid="trailing">
        <a href="https://example.com/">
          <MarkdownExternalLinkContent host="example.com" plainText="https://example.com/">
            https://example.com/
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
      <p data-testid="embedded">
        <a href="https://linear.app/stashgg/issue/STORE-6060">
          <MarkdownExternalLinkContent
            host="linear.app"
            plainText="See https://linear.app/stashgg/issue/STORE-6060"
          >
            See https://linear.app/stashgg/issue/STORE-6060
          </MarkdownExternalLinkContent>
        </a>
      </p>
    </div>,
  );

  // When only "https://" would fit after the prefix, the protocol and host move together.
  const protocolAnchor = screen.container.querySelector('[data-testid="protocol"] a')!;
  const protocolRects = Array.from(protocolAnchor.getClientRects()).filter(
    (rect) => rect.width > 0,
  );
  expect(Math.abs(protocolRects[0]!.top - protocolRects[1]!.top)).toBeLessThan(6);

  expect(screen.container.querySelectorAll('[data-testid="trailing"] wbr')).toHaveLength(0);
  expect(screen.container.querySelectorAll('[data-testid="short"] wbr')).toHaveLength(0);

  // Embedded "https://" inside a multi-word label breaks after the host and path segments, not "://".
  const embeddedWbrs = Array.from(
    screen.container.querySelectorAll('[data-testid="embedded"] wbr'),
  );
  expect(embeddedWbrs.map((node) => node.previousSibling?.textContent)).toEqual([
    "https://linear.app/",
    "stashgg/",
    "issue/",
  ]);
});
