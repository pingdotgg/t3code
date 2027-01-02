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

it("a zoomed image keeps its zoom and pan after a cancelled drawing, as apps/web (#70185)", async () => {
  const canvas = document.createElement("canvas");
  canvas.width = 1600;
  canvas.height = 1200;
  const src = canvas.toDataURL();
  const dialog = document.body.appendChild(document.createElement("div"));
  dialog.setAttribute("role", "dialog");
  const node = dialog.appendChild(document.createElement("div"));
  const show = async () => {
    const detach = attachZoomableImage(
      node,
      { src, name: "shot.png", navigable: false },
      messagesFor("en"),
      () => undefined,
    );
    const image = node.querySelector("img")!;
    await new Promise((resolve) => image.addEventListener("load", resolve, { once: true }));
    return { detach, image, viewport: node.querySelector<HTMLElement>('[role="region"]')! };
  };
  const zoomed = await show();
  const fitWidth = zoomed.image.getBoundingClientRect().width;
  zoomed.viewport.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  zoomed.viewport.scrollTo({ left: 120, top: 80 });
  const pan = { left: zoomed.viewport.scrollLeft, top: zoomed.viewport.scrollTop };
  expect(pan.left).toBeGreaterThan(0);
  // Drawing replaces the image; cancelling it shows the image again.
  zoomed.detach();
  node.replaceChildren();
  const back = await show();
  expect(back.image.getBoundingClientRect().width).toBeCloseTo(fitWidth * 2, 0);
  expect({ left: back.viewport.scrollLeft, top: back.viewport.scrollTop }).toEqual(pan);
  back.detach();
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
