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

it("selects the whole line on triple-click across a slash-separated external link", async () => {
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

it("adds bounded slash break points to formatted link labels without losing markup", async () => {
  await using screen = await render(
    <div className="chat-markdown text-sm">
      <p data-testid="wrapped-strong">
        <a href="https://example.com/team/docs">
          <MarkdownLinkContext value>
            <MarkdownExternalLinkContent host="example.com" plainText={null}>
              <strong>{"https://example.com/team/docs"}</strong>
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

  const strongWbrs = Array.from(
    screen.container.querySelectorAll('[data-testid="wrapped-strong"] strong wbr'),
  );
  expect(strongWbrs.map((node) => node.previousSibling?.textContent)).toEqual([
    "https://example.com/",
    "team/",
  ]);

  expect(
    screen.container.querySelectorAll('[data-testid="bounded-formatted"] wbr').length,
  ).toBeLessThanOrEqual(64);
});
