import { chatMarkdownClipboardPayload } from "@t3tools/shared/markdownClipboard";
import { afterEach, expect, it } from "vite-plus/test";

import { messagesFor } from "../../i18n/messages.ts";
import { renderWordsHtml } from "../wordsMarkdown.ts";
import { markdownImageSource, prepareImages } from "./images.ts";
import { attachZoomableImage } from "./zoomableImage.ts";

afterEach(() => document.body.replaceChildren());

const paragraphOf = (markdown: string) => {
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(markdown);
  prepareImages(template.content, undefined, false, messagesFor("en"), "en");
  const root = document.createElement("div");
  root.append(template.content);
  document.body.append(root);
  const paragraph = root.querySelector("p");
  if (paragraph === null) throw new Error("no paragraph");
  return paragraph;
};

const copied = (paragraph: HTMLElement) => {
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  const selection = window.getSelection();
  if (selection === null) throw new Error("no selection");
  selection.removeAllRanges();
  selection.addRange(range);
  return chatMarkdownClipboardPayload(selection)?.text ?? "";
};

it.each([
  'See ![Q&amp;amp;A](missing.png "Use &amp;copy; here") now.',
  "See ![a\\*b\\*c](missing.png) now.",
  "See ![the \\`config\\` file](missing.png) now.",
  "See ![x \\~\\~old\\~\\~ y](missing.png) now.",
  "See ![\\_draft\\_ shot](missing.png) now.",
  "See ![\\<https://example.com\\> and \\<dev@example.com\\>](missing.png) now.",
  'See <img src="missing.png" alt="&amp;#10; one&#10;&#10;# two"> now.',
  'See <img src="missing.png" alt="Shot" title="one&#13;&#10;&#13;&#10;two"> now.',
  String.raw`See ![C:\Users\alice\shot_1.png](missing.png) now.`,
  'See ![Shot](<> "my caption") now.',
  "See ![costs \\$a\\$ or \\$b\\$](missing.png) now.",
])("copies an image that pastes back as it read, as apps/web: %s", (source) => {
  const paragraph = paragraphOf(source);
  const pasted = paragraphOf(copied(paragraph));
  expect(pasted.textContent).toBe(paragraph.textContent);
});

it("copies an image's literal character references as text, as apps/web", () => {
  expect(copied(paragraphOf('See ![Q&amp;amp;A](missing.png "Use &amp;copy; here") now.'))).toBe(
    'See ![Q\\&amp;A](missing.png "Use \\&copy; here") now.',
  );
});

it.each([
  ["Q&amp;A.png", "![Shot](Q&amp;amp;A.png)"],
  ["https://example.com/a.png?a=1&b=2", "![Shot](https://example.com/a.png?a=1&b=2)"],
  [String.raw`C:\My (Shots)\a.png`, String.raw`![Shot](<C:\My (Shots)\a.png>)`],
  ["C:\\shots\\", "![Shot](C:\\shots&#92;)"],
  [String.raw`dir\.t3\shot.png`, String.raw`![Shot](dir\\.t3\\shot.png)`],
])("writes the destination %j as apps/web does", (src, markdown) => {
  expect(markdownImageSource("Shot", src)).toBe(markdown);
});

it("sizes a host image's loading frame from the size its message recorded, as apps/web (#55894)", () => {
  const frame = (mediaSizes?: Record<string, { width: number; height: number }>) => {
    const template = document.createElement("template");
    template.innerHTML = renderWordsHtml("![shot](shot.png)", false, false);
    prepareImages(template.content, "/repo", true, messagesFor("en"), "en", false, mediaSizes);
    return template.content.querySelector<HTMLElement>("img");
  };
  expect(frame()?.style.aspectRatio).toBe("");
  expect(frame({ "shot.png": { width: 800, height: 400 } })?.style.aspectRatio).not.toBe("");
});

it("leaving a gallery slide cancels its unfinished image download, as apps/web", () => {
  const dialog = document.body.appendChild(document.createElement("div"));
  dialog.setAttribute("role", "dialog");
  const node = dialog.appendChild(document.createElement("div"));
  const detach = attachZoomableImage(
    node,
    { src: "/slow-image.png", name: "slow.png", navigable: true },
    messagesFor("en"),
    () => undefined,
  );
  const image = node.querySelector("img");
  expect(image?.getAttribute("src")).toBe("/slow-image.png");
  detach();
  expect(image?.hasAttribute("src")).toBe(false);
  dialog.remove();
});

it("names a linked audio file by its decoded filename and plays the escaped URL, as apps/web (#60804)", () => {
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(
    "![](https://example.com/My%20Song.mp3?v=1)\n\n![](https://example.com/bad%E0%A4%A.mp3)",
  );
  prepareImages(template.content, undefined, false, messagesFor("en"), "en");
  const audio = [...template.content.querySelectorAll("t3-markdown-audio")];
  expect(audio.map((element) => element.getAttribute("name"))).toEqual([
    "My Song.mp3",
    "bad%E0%A4%A.mp3",
  ]);
  expect(audio[0]?.getAttribute("src")).toBe("https://example.com/My%20Song.mp3?v=1");
});
