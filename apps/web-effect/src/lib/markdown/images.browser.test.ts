import { afterEach, expect, it } from "vite-plus/test";

import { messagesFor } from "../../i18n/messages.ts";
import { renderWordsHtml } from "../wordsMarkdown.ts";
import { prepareImages } from "./images.ts";
import { attachZoomableImage } from "./zoomableImage.ts";

afterEach(() => document.body.replaceChildren());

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

it("shows a picture pasted into a notebook cell and only there, as apps/web (#67053)", () => {
  const cell = document.createElement("template");
  cell.innerHTML = renderWordsHtml(
    "![plot](attachment:plot.png) ![gone](attachment:gone.png) ![proto](attachment:constructor)",
  );
  prepareImages(cell.content, undefined, false, messagesFor("en"), "en", false, undefined, {
    "plot.png": "data:image/png;base64,iVBORw0KGgo=",
  });
  const shown = cell.content;
  expect([...shown.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual([
    "data:image/png;base64,iVBORw0KGgo=",
  ]);
  expect(shown.textContent).toContain("gone");
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml("![plot](attachment:plot.png)");
  prepareImages(template.content, undefined, false, messagesFor("en"), "en");
  expect(template.content.querySelector("img")).toBeNull();
});
