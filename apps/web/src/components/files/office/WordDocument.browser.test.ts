import { createElement } from "react";
import { expect, it, vi } from "vite-plus/test";
import JSZip from "jszip";
import "~/index.css";
import { render } from "../../../../test/render";
import WordDocument from "./WordDocument";

const namespaces = [
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"',
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"',
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
  'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"',
  'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"',
].join(" ");

async function wordFile(body: string) {
  const archive = new JSZip();
  archive.file(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  archive.file(
    "_rels/.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  archive.file(
    "word/document.xml",
    `<w:document ${namespaces} mc:Ignorable="wps"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`,
  );
  return archive.generateAsync({ type: "arraybuffer" });
}

/** A text box run as Word saves it, inline or floating at `left` EMUs from the column. */
function textBox(content: string, left?: number) {
  const frame =
    left === undefined
      ? "wp:inline"
      : 'wp:anchor behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1" simplePos="0" relativeHeight="1"';
  const placement =
    left === undefined
      ? ""
      : `<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>${left}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>`;
  return `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><${frame}>${placement}<wp:extent cx="2800000" cy="600000"/>${left === undefined ? "" : "<wp:wrapNone/>"}<wp:docPr id="1" name="Text Box 1"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2800000" cy="600000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr><wps:txbx><w:txbxContent>${content}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></${frame.split(" ")[0]}></w:drawing></mc:Choice></mc:AlternateContent></w:r>`;
}

const hebrew =
  '<w:p><w:pPr><w:bidi/></w:pPr><w:r><w:rPr><w:rtl/></w:rPr><w:t xml:space="preserve">שלום עולם</w:t></w:r></w:p>';

/** The page's selectable text as it copies: each line break a new line. */
async function copiedText(body: string) {
  const container = document.createElement("div");
  Object.assign(container.style, { display: "flex", width: "800px", height: "1000px" });
  await using _screen = await render(
    createElement(WordDocument, {
      bytes: await wordFile(body),
      onDetails: vi.fn(),
      onError: vi.fn(),
    }),
    { container },
  );
  const layer = () => container.querySelector(".select-text");
  await vi.waitFor(() => expect(layer()?.textContent).toBeTruthy(), { timeout: 20_000 });
  return [...layer()!.childNodes]
    .map((node) => (node.nodeName === "BR" ? "\n" : node.textContent))
    .join("");
}

it("reads right-to-left text in a text box in reading order", async () => {
  expect(await copiedText(`<w:p>${textBox(hebrew)}</w:p>`)).toBe("שלום עולם\n");
});

it("keeps a floating text box's text apart from the body line beside it", async () => {
  expect(
    await copiedText(
      `<w:p><w:r><w:t>Body text</w:t></w:r>${textBox('<w:p><w:r><w:t xml:space="preserve">Big box</w:t></w:r></w:p>', 100_000)}</w:p>`,
    ),
  ).toBe("Big box\nBody text\n");
  expect(
    await copiedText(
      `<w:p><w:pPr><w:bidi/></w:pPr><w:r><w:rPr><w:rtl/></w:rPr><w:t xml:space="preserve">גוף המסמך</w:t></w:r>${textBox(hebrew, 3_000_000)}</w:p>`,
    ),
  ).toBe("שלום עולם\nגוף המסמך\n");
});
