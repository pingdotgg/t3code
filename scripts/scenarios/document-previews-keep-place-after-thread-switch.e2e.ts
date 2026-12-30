/// <reference lib="dom" />
import { expect } from "e2e";
import JSZip from "jszip";

import { test, WEB } from "./t3.ts";

const RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE_RELS = "http://schemas.openxmlformats.org/package/2006/relationships";
const TOPICS = ["Budget", "Hiring", "Launch", "Support", "Research", "Travel"];
const topic = (i: number) => TOPICS[i % TOPICS.length]!;
const numbers = (count: number) => Array.from({ length: count }, (_, i) => i);
const zip = (files: Record<string, string>) => {
  const archive = new JSZip();
  for (const [path, content] of Object.entries(files)) archive.file(path, content);
  return archive.generateAsync({ type: "uint8array" });
};
const contentTypes = (parts: Record<string, string>) =>
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${Object.entries(
    parts,
  )
    .map(
      ([part, type]) =>
        `<Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`,
    )
    .join("")}</Types>`;
const mainPart = (target: string) =>
  `<Relationships xmlns="${PACKAGE_RELS}"><Relationship Id="rId1" Type="${RELS}/officeDocument" Target="${target}"/></Relationships>`;

const report = () => {
  const run = (text: string, size: number) =>
    `<w:r><w:rPr><w:sz w:val="${size}"/></w:rPr><w:t>${text}</w:t></w:r>`;
  const chapters = numbers(20).map(
    (i) =>
      `<w:p><w:pPr><w:pageBreakBefore/></w:pPr>${run(`Chapter ${i + 1}: ${topic(i)}`, 48)}</w:p>${`<w:p>${run(`Notes about ${topic(i).toLowerCase()} for the quarterly report.`, 24)}</w:p>`.repeat(18)}`,
  );
  return zip({
    "[Content_Types].xml": contentTypes({
      "word/document.xml": "wordprocessingml.document.main",
    }),
    "_rels/.rels": mainPart("word/document.xml"),
    "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${chapters.join("")}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`,
  });
};

const deck = () => {
  const slides = numbers(12);
  const ns = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="${RELS}"`;
  return zip({
    "[Content_Types].xml": contentTypes({
      "ppt/presentation.xml": "presentationml.presentation.main",
      ...Object.fromEntries(
        slides.map((i) => [`ppt/slides/slide${i + 1}.xml`, "presentationml.slide"]),
      ),
    }),
    "_rels/.rels": mainPart("ppt/presentation.xml"),
    "ppt/presentation.xml": `<p:presentation ${ns}><p:sldIdLst>${slides.map((i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("")}</p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `<Relationships xmlns="${PACKAGE_RELS}">${slides.map((i) => `<Relationship Id="rId${i + 1}" Type="${RELS}/slide" Target="slides/slide${i + 1}.xml"/>`).join("")}</Relationships>`,
    ...Object.fromEntries(
      slides.map((i) => [
        `ppt/slides/slide${i + 1}.xml`,
        `<p:sld ${ns}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="600000" y="1900000"/><a:ext cx="7900000" cy="1300000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr lang="en-US" sz="5400"/><a:t>${i + 1}. ${topic(i)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      ]),
    ),
  });
};

const workbook = () => {
  const sheets = ["Overview", "Actuals", "Forecast"];
  return zip({
    "xl/workbook.xml": `<workbook xmlns:r="${RELS}"><sheets>${sheets.map((name, i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="sheet${i + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships>${sheets.map((_, i) => `<Relationship Id="sheet${i + 1}" Type="${RELS}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
    ...Object.fromEntries(
      sheets.map((_, i) => [
        `xl/worksheets/sheet${i + 1}.xml`,
        `<worksheet><sheetData>${numbers(200)
          .map(
            (row) =>
              `<row r="${row + 1}">${["A", "B", "C"].map((column, c) => `<c r="${column}${row + 1}"><v>${(i + 1) * 1000 + row * 10 + c}</v></c>`).join("")}</row>`,
          )
          .join("")}</sheetData></worksheet>`,
      ]),
    ),
  });
};

const book = () => {
  const chapters = numbers(8);
  return zip({
    "META-INF/container.xml":
      '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    "book.opf": `<package><manifest>${chapters.map((i) => `<item id="c${i}" href="c${i}.xhtml" media-type="application/xhtml+xml"/>`).join("")}</manifest><spine>${chapters.map((i) => `<itemref idref="c${i}"/>`).join("")}</spine></package>`,
    ...Object.fromEntries(
      chapters.map((i) => [
        `c${i}.xhtml`,
        `<html><head><title>${topic(i)}</title></head><body><h1>Chapter ${i + 1}: ${topic(i)}</h1>${numbers(
          60,
        )
          .map((p) => `<p>Paragraph ${p + 1} of the ${topic(i).toLowerCase()} chapter.</p>`)
          .join("")}</body></html>`,
      ]),
    ),
  });
};

test(
  "Word, PowerPoint, Excel and EPUB previews keep their place after switching threads",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", {
      "report.docx": await report(),
      "deck.pptx": await deck(),
      "budget.xlsx": await workbook(),
      "guide.epub": await book(),
    });
    const reading = await t3.thread({ project, title: "Reading", messages: ["Read the files"] });
    await t3.thread({ project, title: "Other work", messages: ["Something else"] });
    await t3.open(reading);
    await screen.getByText("fixture turn complete", { exact: false }).waitFor();

    const open = async (name: string) => {
      await browser.keyboard.press("Control+p");
      await screen.getByPlaceholder("Search files…").fill(name);
      // Rows move while the list filters, so a tap before it settles can miss.
      await expect
        .poll(() =>
          browser.evaluate(
            () =>
              document.querySelectorAll("[data-testid=project-file-picker] [role=option]").length,
          ),
        )
        .toBe(1);
      await screen.getByRole("option", name, { exact: false }).tap();
    };
    const centerOf = (selector: string) =>
      browser.evaluate((target) => {
        const shown = [...document.querySelectorAll(target)].find(
          (element) => !element.closest("[inert]"),
        );
        const box = shown?.getBoundingClientRect();
        return box && box.height > 0
          ? { x: box.x + box.width / 2, y: box.y + box.height / 2 }
          : null;
      }, selector);
    const wheel = async (selector: string, distance: number) => {
      await expect.poll(() => centerOf(selector), { timeout: 30_000 }).not.toBeNull();
      const point = (await centerOf(selector))!;
      await browser.mouse.move(point.x, point.y);
      await browser.mouse.wheel(0, distance);
    };
    // Waits until the viewer has left `start` and holds still between two reads.
    const settledAwayFrom = async (start: string, read: () => Promise<string>) => {
      let last: string | undefined;
      await expect
        .poll(async () => {
          const now = await read();
          const settled = now !== start && now === last;
          last = now;
          return settled;
        })
        .toBe(true);
      return last!;
    };
    // Recently shown documents stay mounted in an inert layer, so look only at the shown one.
    const pageInView = () =>
      browser.evaluate(() => {
        const viewer = [...document.querySelectorAll("[data-office-pages]")].find(
          (element) => !element.closest("[inert]"),
        );
        const top = viewer?.getBoundingClientRect().top ?? 0;
        const page = [...(viewer?.querySelectorAll("[role=group]") ?? [])].find(
          (element) => element.getBoundingClientRect().bottom > top + 24,
        );
        return `${page?.getAttribute("aria-label")} ${Math.round(viewer?.scrollTop ?? 0)}`;
      });
    const cellInView = () =>
      browser.evaluate(() => {
        const grid = document.querySelector('[role="grid"]');
        return `${grid?.getAttribute("aria-label")} ${grid?.getAttribute("aria-activedescendant")} ${Math.round(grid?.scrollTop ?? 0)}`;
      });
    const chapterInView = () =>
      browser.evaluate(() => {
        const page = document.querySelector<HTMLIFrameElement>(
          'iframe[title^="guide.epub"]',
        )?.contentDocument;
        return `${page?.querySelector("h1")?.textContent} ${page?.documentElement?.style.zoom} ${Math.round(page?.defaultView?.scrollY ?? 0)}`;
      });

    const leaveAndReturn = async (
      name: string,
      read: () => Promise<string>,
      move: () => Promise<void>,
    ) => {
      const start = await read();
      await move();
      const before = await settledAwayFrom(start, read);
      await app.screenshot(`${name}-before-switching`);
      await screen.getByRole("button", "Other work,", { exact: false }).press("Enter");
      await screen.getByRole("button", "Thread actions for Other work").waitFor();
      await screen.getByRole("button", "Reading,", { exact: false }).press("Enter");
      await screen.getByRole("button", "Thread actions for Reading").waitFor();
      try {
        await expect.poll(read, { timeout: 15_000 }).toBe(before);
      } finally {
        await app.screenshot(`${name}-after-returning`);
      }
    };

    await open("report.docx");
    await browser
      .locator('[aria-label="Page 20"]')
      .waitFor({ state: "attached", timeout: 120_000 });
    await leaveAndReturn("word", pageInView, () => wheel("[data-office-pages]", 3000));

    await open("deck.pptx");
    await screen.getByText("Slide 1 of 12").waitFor({ timeout: 120_000 });
    await leaveAndReturn("powerpoint", pageInView, () => wheel("[data-office-pages]", 700));

    await open("budget.xlsx");
    await screen.getByRole("grid", "Overview").waitFor({ timeout: 120_000 });
    await leaveAndReturn("excel", cellInView, async () => {
      await screen.getByRole("tab", "Forecast").tap();
      await screen.getByRole("grid", "Forecast").tap();
      await browser.keyboard.press("Control+ArrowDown");
    });

    await open("guide.epub");
    const next = screen.getByRole("button", "Next chapter");
    await next.waitFor({ timeout: 120_000 });
    await expect.poll(chapterInView).toMatch(/^Chapter 1:/);
    await leaveAndReturn("epub", chapterInView, async () => {
      await next.tap();
      await next.tap();
      await expect.poll(chapterInView).toMatch(/^Chapter 3:/);
      await screen.getByRole("button", "Increase reading size").tap();
      await expect.poll(chapterInView).not.toMatch(/ 1 \d+$/);
      await wheel('iframe[title^="guide.epub"]', 900);
    });
  },
);
