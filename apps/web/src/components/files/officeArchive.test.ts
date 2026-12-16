import JSZip from "jszip";
import { describe, expect, it } from "vite-plus/test";

import { prepareOffice } from "./officeArchive";
import { unlockOpenDocument } from "./openDocumentEncryption";

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const V = 'xmlns:v="urn:schemas-microsoft-com:vml"';
const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const relationship = (type: string, target: string) =>
  `<Relationship Id="${type}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
const paragraph = (text: string, properties = "") =>
  `<w:p>${properties}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

async function wordFile(
  body: string,
  parts: Partial<Record<"styles" | "numbering" | "header" | "footer" | "footnotes", string>> = {},
  section = "",
  extraRels = "",
  media: Record<string, string> = {},
) {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="svg" ContentType="image/svg+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationship("officeDocument", "word/document.xml")}</Relationships>`,
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${Object.keys(
      parts,
    )
      .map((part) => relationship(part, `${part}.xml`))
      .join("")}${extraRels}</Relationships>`,
  );
  for (const [part, xml] of Object.entries(parts)) zip.file(`word/${part}.xml`, xml);
  for (const [path, data] of Object.entries(media)) zip.file(path, data);
  zip.file(
    "word/document.xml",
    `<w:document ${W} ${V} ${R}><w:body>${body}<w:sectPr>${section}<w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`,
  );
  return zip.generateAsync({ type: "arraybuffer" });
}

async function prepared(bytes: ArrayBuffer) {
  const result = await prepareOffice(bytes, "docx");
  const zip = await JSZip.loadAsync(result.bytes);
  return { truncated: result.truncated, part: (path: string) => zip.file(path)?.async("string") };
}

// regression: the budgets sized for a main-thread renderer cut ordinary documents short.
describe("Word preview limits", () => {
  it("keeps a document whose table follows a long one", async () => {
    const rows = Array.from(
      { length: 500 },
      (_, row) =>
        `<w:tr>${Array.from({ length: 5 }, (_, cell) => `<w:tc>${paragraph(`r${row}c${cell}`)}</w:tc>`).join("")}</w:tr>`,
    ).join("");
    const result = await prepared(
      await wordFile(`<w:tbl>${rows}</w:tbl>${paragraph("After the table")}`),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/document.xml")).toContain("After the table");
  });

  it("keeps the list and style definitions of a long document", async () => {
    const levels = Array.from(
      { length: 9 },
      (_, level) =>
        `<w:lvl w:ilvl="${level}"><w:numFmt w:val="decimal"/><w:lvlText w:val="%${level + 1}."/></w:lvl>`,
    ).join("");
    const numbering = `<w:numbering ${W}>${Array.from({ length: 60 }, (_, list) => `<w:abstractNum w:abstractNumId="${list}">${levels}</w:abstractNum>`).join("")}${Array.from({ length: 60 }, (_, list) => `<w:num w:numId="${list + 1}"><w:abstractNumId w:val="${list}"/></w:num>`).join("")}</w:numbering>`;
    const styles = `<w:styles ${W}>${Array.from(
      { length: 1_500 },
      (_, style) =>
        `<w:style w:type="paragraph" w:styleId="S${style}">${style % 10 ? `<w:basedOn w:val="S${style - 1}"/>` : ""}<w:pPr><w:spacing w:after="${style}"/></w:pPr><w:rPr><w:sz w:val="22"/></w:rPr></w:style>`,
    ).join("")}</w:styles>`;
    const result = await prepared(
      await wordFile(
        Array.from({ length: 6_000 }, (_, index) =>
          paragraph(
            `Item ${index}`,
            `<w:pPr><w:pStyle w:val="S${index % 1_500}"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${(index % 60) + 1}"/></w:numPr></w:pPr>`,
          ),
        ).join(""),
        { styles, numbering },
      ),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/numbering.xml")).toBe(numbering);
    expect(await result.part("word/styles.xml")).toBe(styles);
    expect(await result.part("word/document.xml")).toContain("Item 5999");
  });

  it("keeps the lists of a document with picture bullets, with their text bullets", async () => {
    const picture = `<w:numPicBullet w:numPicBulletId="0"><w:pict><v:shape style="width:9pt;height:9pt"><v:imagedata r:id="rId1"/></v:shape></w:pict></w:numPicBullet>`;
    const pictured = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="\uf0b7"/><w:lvlPicBulletId w:val="0"/></w:lvl></w:abstractNum>`;
    const numbered = `<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>`;
    const lists = `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>`;
    const result = await prepared(
      await wordFile(paragraph("Item", `<w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr>`), {
        numbering: `<w:numbering ${W} ${V} ${R}>${picture}${pictured}${numbered}${lists}</w:numbering>`,
      }),
    );
    expect(await result.part("word/numbering.xml")).toBe(
      `<w:numbering ${W} ${V} ${R}>${pictured.replace('<w:lvlPicBulletId w:val="0"/>', "")}${numbered}${lists}</w:numbering>`,
    );
  });

  const text = "x".repeat(140_000);
  it("drops several relationships and keeps the ones between them", async () => {
    const hyperlink = (id: string, target: string) =>
      `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${target}" TargetMode="External"/>`;
    const result = await prepared(
      await wordFile(
        paragraph("Body text"),
        {},
        "",
        hyperlink("drop1", " https://") +
          hyperlink("keep", "https://example.com/") +
          hyperlink("drop2", "\\\\server\\share"),
      ),
    );
    expect(await result.part("word/_rels/document.xml.rels")).toBe(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${hyperlink("keep", "https://example.com/")}</Relationships>`,
    );
  });
  it.each([
    ["on its own", `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`],
    [
      "after an empty paragraph in a text box",
      `<w:p><w:r><w:pict><v:shape><v:textbox><w:txbxContent><w:p/></w:txbxContent></v:textbox></v:shape></w:pict></w:r><w:r><w:t>${text}</w:t></w:r></w:p>`,
    ],
    ["written as CDATA", `<w:p><w:r><w:t><![CDATA[${text}]]></w:t></w:r></w:p>`],
  ])("stops before a paragraph too long to lay out %s", async (_, long) => {
    const result = await prepared(
      await wordFile(paragraph("Kept") + long + paragraph("Not reached")),
    );
    expect(result.truncated).toBe(true);
    const document = await result.part("word/document.xml");
    expect(document).toContain("Kept");
    expect(document).not.toContain("Not reached");
  });

  it("counts only the text a paragraph lays out", async () => {
    const formatted = `<w:p>${" ".repeat(140_000)}<w:r><w:instrText>${"x".repeat(140_000)}</w:instrText></w:r><w:r><w:t>${"x".repeat(40_000)}</w:t></w:r></w:p>`;
    const result = await prepared(await wordFile(formatted + paragraph("After")));
    expect(result.truncated).toBe(false);
    expect(await result.part("word/document.xml")).toContain("After");
  });

  it("keeps a long header", async () => {
    const header = `<w:hdr ${W}>${Array.from({ length: 3_000 }, (_, line) => paragraph(`Header line ${line}`)).join("")}</w:hdr>`;
    const footer = `<w:ftr ${W}>${paragraph("Footer")}</w:ftr>`;
    const footnotes = `<w:footnotes ${W}><w:footnote w:id="1">${paragraph("Note")}</w:footnote></w:footnotes>`;
    const result = await prepared(
      await wordFile(
        `<w:p><w:r><w:t>Body</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>`,
        { header, footer, footnotes },
        `<w:headerReference w:type="default" r:id="header"/><w:footerReference w:type="default" r:id="footer"/>`,
      ),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/header.xml")).toBe(header);
    expect(await result.part("word/footer.xml")).toBe(footer);
    expect(await result.part("word/footnotes.xml")).toBe(footnotes);
    expect(await result.part("word/document.xml")).toContain("Body");
  });

  it("drops a malformed external hyperlink relationship while keeping body text", async () => {
    const result = await prepared(
      await wordFile(
        paragraph("Body text"),
        {},
        "",
        `<Relationship Id="badLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="http://[placeholder]/" TargetMode="External"/>`,
      ),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/document.xml")).toContain("Body text");
    expect(await result.part("word/_rels/document.xml.rels")).not.toContain("badLink");
  });

  it("keeps a document with an embedded SVG image", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
    const body = `${paragraph("Before")}<w:p><w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" r:embed="image"/></w:drawing></w:r></w:p>`;
    const result = await prepared(
      await wordFile(body, {}, "", relationship("image", "media/image1.svg"), {
        "word/media/image1.svg": svg,
      }),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/document.xml")).toContain("Before");
    expect(await result.part("word/media/image1.svg")).toBe(svg);
  });

  it("keeps a VML picture whose imagedata carries a shape id before r:id", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
    const body = `<w:p><w:r><w:pict><v:shape><v:imagedata id="_x0000_i1025" r:id="image"/></v:shape></w:pict></w:r></w:p>`;
    const result = await prepared(
      await wordFile(body, {}, "", relationship("image", "media/image1.svg"), {
        "word/media/image1.svg": svg,
      }),
    );
    expect(await result.part("word/media/image1.svg")).toBe(svg);
  });
});

async function workbookFile(
  target: string,
  sheetPath: string,
  extraRels = "",
  targetMode = "Internal",
  worksheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>`,
  sharedStrings?: string,
) {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationship("officeDocument", "xl/workbook.xml")}</Relationships>`,
  );
  zip.file(
    "xl/workbook.xml",
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ${R}><sheets><sheet name="Sample" sheetId="1" r:id="sheet"/></sheets></workbook>`,
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="sheet" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${target}" TargetMode="${targetMode}"/>${extraRels}</Relationships>`,
  );
  zip.file(sheetPath, worksheet);
  if (sharedStrings !== undefined) zip.file("xl/sharedStrings.xml", sharedStrings);
  return zip.generateAsync({ type: "arraybuffer" });
}

describe("Workbook relationship targets", () => {
  it.each(["sheet 1.xml", "sheet%201.xml", "sheet#1.xml"])(
    "prepares a worksheet whose ZIP name matches its target literally (%s)",
    async (name) => {
      const result = await prepareOffice(
        await workbookFile(`worksheets/${name}`, `xl/worksheets/${name}`),
        "xlsx",
      );
      const zip = await JSZip.loadAsync(result.bytes);
      expect(result.truncated).toBe(false);
      expect(await zip.file(`xl/worksheets/${name}`)?.async("string")).toContain("42");
    },
  );

  it("refuses a worksheet whose relationship is external", async () => {
    await expect(
      prepareOffice(
        await workbookFile("worksheets/sheet2.xml", "xl/worksheets/sheet2.xml", "", "External"),
        "xlsx",
      ),
    ).rejects.toMatchObject({ code: "workbook-sheet-count" });
  });

  it("handles a malformed external relationship in workbook relationships", async () => {
    const result = await prepareOffice(
      await workbookFile(
        "worksheets/sheet1.xml",
        "xl/worksheets/sheet1.xml",
        `<Relationship Id="ext" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLinkPath" Target="http://[placeholder]/" TargetMode="External"/>`,
      ),
      "xlsx",
    );
    const zip = await JSZip.loadAsync(result.bytes);
    expect(result.truncated).toBe(false);
    expect(await zip.file("xl/worksheets/sheet1.xml")?.async("string")).toContain("42");
  });
});

describe("Workbook preview limits", () => {
  it("does not split a surrogate pair when truncating cell text", async () => {
    const prefix = "a".repeat(4095);
    const result = await prepareOffice(
      await workbookFile(
        "worksheets/sheet1.xml",
        "xl/worksheets/sheet1.xml",
        "",
        "Internal",
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${prefix}🚀tail</t></is></c></row></sheetData></worksheet>`,
      ),
      "xlsx",
    );
    const zip = await JSZip.loadAsync(result.bytes);
    const sheet = await zip.file("xl/worksheets/sheet1.xml")?.async("string");
    expect(result.truncated).toBe(true);
    expect(sheet).toContain(`<t>${prefix}</t>`);
    expect(sheet).not.toContain("\ufffd");
  });
});

describe("Worksheet bounding", () => {
  it.each([
    ["Transitional", "", ' xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'],
    ["Strict", "x:", ' xmlns:x="http://purl.oclc.org/ooxml/spreadsheetml/main"'],
    ["un-namespaced", "", ""],
  ])("omits shared and inline phonetic runs in %s XML", async (_, p, namespace) => {
    const run = `<${p}rPh sb="0"\r\n eb="2"><${p}t>カンジ🐈</${p}t></${p}rPh>`;
    const emptyRun = `<${p}rPh sb="0" eb="2"/>`;
    const markup = `<${p}t xml:space="preserve"> 漢😀 </${p}t><!-- <rPh/> --><${p}t><![CDATA[<rPh><t>literal</t></rPh>]]>&lt;rPh&gt;字</${p}t>`;
    const controls = `<other:rPh><other:t>foreign</other:t></other:rPh><${p}phoneticPr fontId="0"/>`;
    const strings = (content: string) =>
      `<${p}sst${namespace} xmlns:other="urn:other"><${p}si>${content}</${p}si><${p}si><${p}t>次</${p}t></${p}si></${p}sst>`;
    const sheet = (content: string) =>
      `<${p}worksheet${namespace} xmlns:other="urn:other"><${p}sheetData><${p}row r="1"><${p}c r="A1" t="s"><${p}v>0</${p}v></${p}c><${p}c r="B1" t="inlineStr"><${p}is>${content}</${p}is></${p}c></${p}row></${p}sheetData></${p}worksheet>`;
    const target = "worksheets/sheet1.xml";
    const path = `xl/${target}`;
    const original = markup + run + emptyRun + run + controls;
    const result = await prepareOffice(
      await workbookFile(target, path, "", "Internal", sheet(original), strings(original)),
      "xlsx",
    );
    const zip = await JSZip.loadAsync(result.bytes);
    expect(result.truncated).toBe(false);
    expect(await zip.file("xl/sharedStrings.xml")?.async("string")).toBe(
      strings(markup + controls),
    );
    expect(await zip.file(path)?.async("string")).toBe(sheet(markup + controls));
  });

  it("counts displayed text against the shared and inline string limits", async () => {
    const visible = "字".repeat(4094) + "😀";
    const text = `<t>${visible}</t><rPh sb="0" eb="2"><t>読み</t></rPh>`;
    const sheet = `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is>${text}</is></c></row></sheetData></worksheet>`;
    const target = "worksheets/sheet1.xml";
    const result = await prepareOffice(
      await workbookFile(
        target,
        `xl/${target}`,
        "",
        "Internal",
        sheet,
        `<sst><si>${text}</si></sst>`,
      ),
      "xlsx",
    );
    const zip = await JSZip.loadAsync(result.bytes);
    expect(result.truncated).toBe(false);
    expect(await zip.file(`xl/${target}`)?.async("string")).toBe(
      sheet.replace(text, `<t>${visible}</t>`),
    );
  });

  it("preserves form control and OLE anchors when bounding a worksheet", async () => {
    const transitional = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const strict = "http://purl.oclc.org/ooxml/spreadsheetml/main";
    const anchor = `<anchor moveWithCells="1"><from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></from><to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></to></anchor>`;
    const worksheet = `<worksheet xmlns="${transitional}" ${R} xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing">
      <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Buy milk</t></is></c><c r="B1"><v>42</v></c></row></sheetData>
      <oleObjects><mc:AlternateContent><mc:Choice Requires="x14"><oleObject progId="Package" shapeId="1026" r:id="rId4"><objectPr>${anchor}</objectPr></oleObject></mc:Choice></mc:AlternateContent></oleObjects>
      <controls><mc:AlternateContent><mc:Choice Requires="x14"><control shapeId="1025" r:id="rId3" name="Check Box 1"><controlPr>${anchor}</controlPr></control></mc:Choice></mc:AlternateContent></controls>
    </worksheet>`;
    const target = "worksheets/sheet1.xml";
    const sheetPath = `xl/${target}`;
    const file = (xml: string) => workbookFile(target, sheetPath, "", "Internal", xml);
    const result = await prepareOffice(await file(worksheet), "xlsx");
    const zip = await JSZip.loadAsync(result.bytes);
    expect(result.truncated).toBe(false);
    expect(await zip.file(sheetPath)?.async("string")).toBe(worksheet);

    for (const namespace of [transitional, strict, ""]) {
      const xmlns = namespace ? ` xmlns="${namespace}"` : "";
      const invalid = `<worksheet${xmlns}><sheetData/><row r="1"/></worksheet>`;
      await expect(prepareOffice(await file(invalid), "xlsx")).rejects.toMatchObject({
        code: "workbook-structure",
      });
    }
  });
});

describe("Case-insensitive XML size limits", () => {
  it("rejects uppercase .XML entries exceeding 8 MiB in office archives", async () => {
    const zip = new JSZip();
    zip.file("ppt/slides/slide1.XML", new Uint8Array(8 * 1024 * 1024 + 1));
    const bytes = await zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
    await expect(prepareOffice(bytes, "pptx")).rejects.toMatchObject({
      code: "office-too-large-expanded",
    });
  });

  it("rejects uppercase .XML entries exceeding 8 MiB in encrypted OpenDocument manifests", async () => {
    const zip = new JSZip();
    const manifestXml =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">` +
      `<manifest:file-entry manifest:full-path="content.XML" manifest:size="${8 * 1024 * 1024 + 1}">` +
      `<manifest:encryption-data manifest:checksum-type="SHA1/1K" manifest:checksum="AAAAAAAAAAAAAAAAAAAAAAAAAAA=">` +
      `<manifest:algorithm manifest:algorithm-name="http://www.w3.org/2001/04/xmlenc#aes256-cbc" manifest:initialisation-vector="AAAAAAAAAAAAAAAAAAAAAA=="/>` +
      `<manifest:key-derivation manifest:key-derivation-name="PBKDF2" manifest:iteration-count="1" manifest:salt="AAAAAAAAAAAAAAAAAAAAAA=="/>` +
      `</manifest:encryption-data>` +
      `</manifest:file-entry>` +
      `</manifest:manifest>`;
    zip.file("META-INF/manifest.xml", manifestXml);
    await expect(unlockOpenDocument(zip, "open me")).rejects.toMatchObject({
      code: "office-too-large-expanded",
    });
  });
});
