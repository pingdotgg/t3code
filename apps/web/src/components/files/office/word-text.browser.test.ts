import JSZip from "jszip";
import { expect, it } from "vite-plus/test";
import { openWordDocument } from "./word-document";

const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;

async function textBoxDocument(paragraphs: string[]) {
  const box = `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV><wp:extent cx="2880000" cy="1800000"/><wp:wrapSquare wrapText="bothSides"/><wp:docPr id="1" name="Box"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2880000" cy="1800000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr><wps:txbx><w:txbxContent>${paragraphs.map((p) => `<w:p>${p}</w:p>`).join("")}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`;
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${w}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><w:body><w:p>${box}${run("Anchor text.")}</w:p></w:body></w:document>`,
  );
  return zip.generateAsync({ type: "uint8array" });
}

it("copies a wrapped text box paragraph as one line with its own breaks and tabs", async () => {
  const words =
    "Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua";
  const word = await openWordDocument(
    await textBoxDocument([
      run(words),
      `${run("Before break")}<w:r><w:br/></w:r>${run("after break")}`,
      `${run("Left")}<w:r><w:tab/></w:r>${run("Right")}`,
      run("שלום עולם"),
    ]),
    document.fonts,
  );
  const spans = word.text(0);
  const copied = spans
    .map((span) => span.text + (span.after === "br" ? "\n" : span.after === "tab" ? "\t" : ""))
    .join("");

  expect(copied).toContain(`${words}\n`);
  expect(copied).toContain("Before break\nafter break\n");
  expect(copied).toContain("Left\tRight\n");
  expect(copied).toContain("שלום עולם\n");
  expect(spans.find((span) => span.text.startsWith("Lorem"))?.text).toMatch(/^Lorem ipsum /);
});
