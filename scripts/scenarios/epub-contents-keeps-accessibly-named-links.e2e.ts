import { expect } from "e2e";
import JSZip from "jszip";

import { test, WEB } from "./t3.ts";

async function book() {
  return new JSZip()
    .file("mimetype", "application/epub+zip")
    .file(
      "META-INF/container.xml",
      '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    )
    .file(
      "book.opf",
      `<package><manifest>
        <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
        <item id="opening" href="opening.xhtml" media-type="application/xhtml+xml"/>
        <item id="closing" href="closing.xhtml" media-type="application/xhtml+xml"/>
        <item id="star" href="star.svg" media-type="image/svg+xml"/>
      </manifest><spine><itemref idref="opening"/><itemref idref="closing"/></spine></package>`,
    )
    .file(
      "nav.xhtml",
      `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
        <li><a href="opening.xhtml">Opening scene</a></li>
        <li><a href="closing.xhtml" aria-label="Closing scene"><img src="star.svg" alt=""/></a></li>
      </ol></nav></body></html>`,
    )
    .file("opening.xhtml", "<html><body><p>The train arrives.</p></body></html>")
    .file("closing.xhtml", "<html><body><p>The train departs.</p></body></html>")
    .file(
      "star.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>',
    )
    .generateAsync({ type: "uint8array" });
}

test(
  "EPUB contents includes a chapter whose image link has an accessible name",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", { "journey.epub": await book() });
    const thread = await t3.thread({ project, title: "Read a book", messages: ["Start"] });
    await t3.open(thread);
    await screen.getByText("fixture turn complete", { exact: false }).waitFor();
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("journey.epub");
    await screen.getByRole("option", "journey.epub", { exact: false }).tap();
    const picker = screen.getByRole("combobox", "Chapter", { exact: true });
    // Cold dev servers can reload while optimizing the EPUB worker.
    await picker.waitFor({ timeout: 120_000 });
    await picker.tap();
    await screen.getByRole("option", "Opening scene", { exact: true }).waitFor();

    try {
      await expect(screen.getByRole("option", "Closing scene", { exact: true })).toBeVisible();
    } finally {
      await app.screenshot("contents-of-the-illustrated-epub");
    }
  },
);
