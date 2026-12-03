/// <reference lib="dom" />
import { expect } from "e2e";
import JSZip from "jszip";

import { test, WEB } from "./t3.ts";

test(
  "An EPUB preview loads a stylesheet imported without a space",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const book = await new JSZip()
      .file("mimetype", "application/epub+zip", { compression: "STORE" })
      .file(
        "META-INF/container.xml",
        '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:example:field-guide</dc:identifier><dc:title>Field guide</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-12-01T00:00:00Z</meta></metadata>
        <manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="style" href="chapter.css" media-type="text/css"/></manifest>
        <spine><itemref idref="chapter"/></spine>
      </package>`,
      )
      .file(
        "chapter.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
        <head><title>Field guide</title><style>@import"chapter.css";</style></head>
        <body><nav epub:type="toc" hidden="hidden"><ol><li><a href="#opening">Opening</a></li></ol></nav>
        <p id="opening">The first passage.</p></body>
      </html>`,
      )
      .file("chapter.css", "#opening { color: rgb(0, 90, 190); font-weight: bold; }")
      .generateAsync({ type: "uint8array" });
    const project = await t3.project("demo", { "field-guide.epub": book });
    const input = { project, title: "Preview a file", messages: ["Start"] };
    const thread = await t3.thread({ ...input, model: "default" }).catch((error: unknown) => {
      if (!String(error).includes("Model default is not advertised by provider devReplay.")) {
        throw error;
      }
      return t3.thread(input);
    });
    await t3.open(thread);
    await screen
      .getByRole("button", "Fork from this response", { exact: true })
      .waitFor({ state: "attached" });

    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("field-guide.epub");
    await screen.getByRole("option", "field-guide.epub", { exact: false }).tap();
    const iframe = 'iframe[title^="field-guide.epub"]';
    await browser
      .frameLocator(iframe)
      .getByText("The first passage.")
      .waitFor({ state: "visible", timeout: 120_000 });
    await app.screenshot("epub-chapter-formatting");
    const color = await browser.evaluate((selector) => {
      const frame = document.querySelector<HTMLIFrameElement>(selector)!;
      return getComputedStyle(frame.contentDocument!.getElementById("opening")!).color;
    }, iframe);
    expect(color).toBe("rgb(0, 90, 190)");
  },
);
