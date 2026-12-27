// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { expect, it } from "vite-plus/test";
import { extractDocumentText } from "./documentTextWorker.ts";

function storedZip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, "utf8");
    const data = Buffer.from(content, "utf8");
    const crc = NodeZlib.crc32(data) >>> 0;
    const local = Buffer.alloc(30 + nameBytes.length + data.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    data.copy(local, 30 + nameBytes.length);
    locals.push(local);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centrals.push(central);
    offset += local.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, eocd]);
}

const cellHeading = "## Cell 1 (code)\n";
const outputHeading = "\nOutput:\n";

it.each([
  {
    name: "omits the output heading when only half an emoji fits after it",
    source: "x".repeat(1_000_000 - cellHeading.length - outputHeading.length - 1),
    outputs: ["😀"],
    remainder: "\n\n[Extracted text truncated at document extraction limits.]",
  },
  {
    name: "keeps reading after a high surrogate in an output below the limit",
    source: "run()",
    outputs: ["\uD83D", "\uDE00"],
    remainder: "\nOutput:\n\uD83D\n\uDE00\n\n## Cell 2 (markdown)\nLater cell",
  },
])("$name", async ({ source, outputs, remainder }) => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-notebook-budget-"));
  try {
    const path = NodePath.join(folder, "output.ipynb");
    await NodeFSP.writeFile(
      path,
      JSON.stringify({
        cells: [
          {
            cell_type: "code",
            source,
            outputs: outputs.map((text) => ({ output_type: "stream", text })),
          },
          { cell_type: "markdown", source: "Later cell" },
        ],
      }),
    );
    const extracted = await extractDocumentText(path, ".ipynb");
    expect(extracted.slice(source.length + cellHeading.length)).toBe(remainder);
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("shows slide names and page numbers in text extracted from ODP attachments", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-odp-slides-"));
  try {
    const path = NodePath.join(folder, "deck.odp");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "content.xml":
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" xmlns:ooo="http://openoffice.org/2010/draw" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0">' +
          '<office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="33% 58%"/></style:style></office:automatic-styles>' +
          '<office:body><office:presentation><draw:page draw:name="Q4 &amp; Results">' +
          '<draw:custom-shape><text:p><loext:page-name xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0">&lt;slide-name&gt;</loext:page-name> / <text:page-number>&lt;number&gt;</text:page-number></text:p></draw:custom-shape>' +
          '<draw:custom-shape draw:name="Visible"><text:p>Visible slide text</text:p><text:p>10<text:span text:style-name="T1">6</text:span> vs 106 users, 10<text:span text:style-name="T1">−3</text:span> s</text:p></draw:custom-shape>' +
          '<draw:custom-shape draw:name="Draft" ooo:display="none"><text:p>Hidden draft</text:p></draw:custom-shape>' +
          '<presentation:notes><draw:frame presentation:class="notes"><draw:text-box><text:p>Speaker notes</text:p></draw:text-box></draw:frame></presentation:notes>' +
          '</draw:page><draw:page draw:name="page2"><text:p><text:page-name>&lt;slide-name&gt;</text:page-name> / <text:page-name>Cached title</text:page-name></text:p></draw:page></office:presentation></office:body></office:document-content>',
      }),
    );
    const extracted = await extractDocumentText(path, ".odp");
    expect(extracted).toContain(
      "## Slide 1\nQ4 & Results / 1\nVisible slide text\n10⁶ vs 106 users, 10⁻³ s\n\nNotes:\nSpeaker notes",
    );
    expect(extracted).toContain("## Slide 2\nSlide 2 / Cached title");
    expect(extracted).not.toContain("Hidden draft");
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps placeholder field text in RTF attachments", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-rtf-placeholders-"));
  try {
    const path = NodePath.join(folder, "placeholder-fields.rtf");
    await NodeFSP.writeFile(
      path,
      String.raw`{\rtf1\ansi Name: {\field{\*\fldinst MACROBUTTON  None fill me}} {\field{\*\fldinst MACROBUTTON  None caf\u233\'e9 \u1048\'3f\u1084\'3f\u1103\'3f \u21517\'3f\u21069\'3f a \{b\} c\\d}} {\v{\field{\*\fldinst MACROBUTTON  None secret}}}{\field{\*\fldinst MACROBUTTON NoMacro [old]}{\fldrslt [shown]}}{\field{\*\fldinst MACROBUTTON NoMacro}{\fldrslt  once}}\par}`,
    );
    expect(await extractDocumentText(path, ".rtf")).toBe(
      "Name: fill me caf\u00e9 \u0418\u043c\u044f \u540d\u524d a {b} c\\d [shown] once",
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("extracts notebook Markdown instead of the IPython object label", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ipynb-markdown-"));
  const placeholder = "<IPython.core.display.Markdown object>";
  try {
    const path = NodePath.join(folder, "survey.ipynb");
    await NodeFSP.writeFile(
      path,
      JSON.stringify({
        cells: [
          {
            cell_type: "code",
            source: "display(Markdown('**Total: 120**'))",
            outputs: [
              {
                output_type: "display_data",
                data: { "text/plain": [placeholder], "text/markdown": ["**Total: 120**"] },
                metadata: {},
              },
              {
                output_type: "display_data",
                data: { "text/plain": placeholder, "text/markdown": " \0" },
                metadata: {},
              },
              {
                output_type: "display_data",
                data: {
                  "text/plain": ["<IPython.core.display.Math object>"],
                  "text/latex": ["$x=42$"],
                },
                metadata: {},
              },
            ],
          },
        ],
      }),
    );
    expect(await extractDocumentText(path, ".ipynb")).toContain(
      `**Total: 120**\n${placeholder}\n$x=42$`,
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps XLSX number formats from splitting rows and columns", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-xlsx-numfmt-"));
  try {
    const path = NodePath.join(folder, "workbook.xlsx");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "xl/workbook.xml":
          '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Inventory_x000A_West&#x9;9" sheetId="1" r:id="b"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels":
          '<Relationships><Relationship Id="b" Target="worksheets/b.xml"/></Relationships>',
        "xl/styles.xml":
          '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd&#xA;&#x9;hh:mm"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>',
        "xl/worksheets/b.xml":
          '<worksheet><row><c r="A1" t="b"><v>1</v></c><c r="B1" t="b"><v>0</v></c></row>' +
          '<row><c s="1"><v>46023.5</v></c><c><v>3</v></c></row></worksheet>',
      }),
    );
    const extracted = await extractDocumentText(path, ".xlsx");
    expect(extracted).toContain("## Sheet: Inventory West 9\ntrue\tfalse");
    expect(extracted).toContain(
      "46023.5 [Excel numFmtId=164; format=yyyy-mm-dd hh:mm; date system 1900]\t3",
    );

    const odsPath = NodePath.join(folder, "workbook.ods");
    await NodeFSP.writeFile(
      odsPath,
      storedZip({
        "content.xml":
          '<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">' +
          '<table:table table:name="Cargo&#xD;&#xA;East"><table:table-row><table:table-cell><text:p>Violet</text:p></table:table-cell><table:table-cell office:value="19"/></table:table-row></table:table>' +
          '<table:table table:name="Second"><table:table-row><table:table-cell><text:p>South</text:p></table:table-cell></table:table-row></table:table>' +
          "</office:document>",
      }),
    );
    expect(await extractDocumentText(odsPath, ".ods")).toContain(
      "## Sheet: Cargo East\nViolet\t19",
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("preserves blank lines inside EPUB code blocks", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-epub-pre-"));
  try {
    const path = NodePath.join(folder, "book.epub");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "META-INF/container.xml":
          '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
        "OEBPS/content.opf":
          '<package><manifest><item id="a" href="a.xhtml"/></manifest><spine><itemref idref="a"/></spine></package>',
        "OEBPS/a.xhtml":
          '<html><body><p>Last chapter</p><pre><code>payload = """A\n<span></span>\n\nB"""</code></pre><p>One\n\n\nTwo</p></body></html>',
      }),
    );
    expect(await extractDocumentText(path, ".epub")).toContain(
      'Last chapter\npayload = """A\n\n\nB"""\nOne\n\nTwo',
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps tabs inside RTF table cells from shifting columns", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-rtf-table-tabs-"));
  try {
    const path = NodePath.join(folder, "tables.rtf");
    await NodeFSP.writeFile(
      path,
      String.raw`{\rtf1\ansi Stock\par\trowd\cellx2000\cellx4000\pard\intbl Item\cell Qty\cell\row\trowd\cellx2000\cellx4000\pard\intbl Granny\tab Smith\par\pard\intbl apples\cell 3\cell\row\pard Total\tab 3\par}`,
    );
    expect(await extractDocumentText(path, ".rtf")).toBe(
      "Stock\nItem\tQty\t\nGranny Smith apples\t3\t\nTotal\t3",
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("preserves inline image alt text in DOCX attachments", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-docx-alt-"));
  try {
    const picture = (properties: string) =>
      '<w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">' +
      properties +
      '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr descr="./icon.png"/></pic:nvPicPr></pic:pic>' +
      "</a:graphicData></a:graphic></wp:inline></w:drawing>";
    const path = NodePath.join(folder, "doc.docx");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "word/document.xml":
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
          "<w:p><w:r><w:t>Open</w:t>" +
          picture('<wp:docPr name="Picture" descr="T3 &amp; Co"/>') +
          picture('<wp:docPr descr="./icon.png"/>') +
          picture('<wp:docPr hidden="1" descr="Hidden"/>') +
          picture(
            '<wp:docPr descr="Decoration"><a:extLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:ext><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst></wp:docPr>',
          ) +
          "<w:t>first.</w:t></w:r></w:p>" +
          "<w:p><w:r>" +
          picture(
            '<wp:docPr descr="Divider"><a:extLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:ext><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst></wp:docPr>',
          ) +
          picture('<wp:docPr descr="Logo"/>') +
          "</w:r></w:p>" +
          '<w:p><w:pPr><w:pStyle w:val="ImageCaption"/></w:pPr><w:r><w:t>Logo</w:t></w:r></w:p>' +
          "</w:body></w:document>",
      }),
    );
    const extracted = await extractDocumentText(path, ".docx");
    expect(extracted).toContain("Open T3 & Co first.\n\nLogo");
    for (const absent of ["icon.png", "Picture", "Divider", "Logo\n\nLogo"]) {
      expect(extracted).not.toContain(absent);
    }
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("preserves fractions in Word and PowerPoint attachments", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-office-math-"));
  try {
    const mathRun = (value: string) => `<eq:r><eq:t>${value}</eq:t></eq:r>`;
    const apply = (name: string, argument: string, properties = "") =>
      `<eq:func>${properties}<eq:fName>${mathRun(name)}</eq:fName><eq:e>${argument}</eq:e></eq:func>`;
    const fraction = (numerator: string, denominator: string, properties = "") =>
      `<eq:f>${properties}<eq:num>${numerator}</eq:num><eq:den>${denominator}</eq:den></eq:f>`;
    const power = (base: string, exponent: string) =>
      `<eq:sSup><eq:e>${base}</eq:e><eq:sup>${exponent}</eq:sup></eq:sSup>`;
    const prescript = (base: string, lower: string, upper: string) =>
      `<eq:sPre><eq:sPrePr><eq:ctrlPr/></eq:sPrePr><eq:sub>${lower}</eq:sub><eq:sup>${upper}</eq:sup><eq:e>${base}</eq:e></eq:sPre>`;
    const accent = (value: string, mark?: string) =>
      `<eq:acc>${mark === undefined ? "" : `<eq:accPr><eq:chr eq:val="${mark}"/></eq:accPr>`}<eq:e>${mathRun(value)}</eq:e></eq:acc>`;
    const bar = (value: string, position?: string) =>
      `<eq:bar>${position === undefined ? "" : `<eq:barPr><eq:pos eq:val="${position}"/></eq:barPr>`}<eq:e>${mathRun(value)}</eq:e></eq:bar>`;
    const limit = (kind: "Low" | "Upp", base: string, value: string) =>
      `<eq:lim${kind}><eq:e>${mathRun(base)}</eq:e><eq:lim>${mathRun(value)}</eq:lim></eq:lim${kind}>`;
    const padding = `<eq:phant><eq:phantPr><eq:show eq:val="off"/></eq:phantPr><eq:e>${mathRun("−")}</eq:e></eq:phant>`;
    const series = (symbol: string, operand = mathRun("i")) =>
      `<eq:nary><eq:naryPr><eq:chr eq:val="${symbol}"/></eq:naryPr><eq:sub>${mathRun("i=1")}</eq:sub>` +
      `<eq:sup>${mathRun("4")}</eq:sup><eq:e>${operand}</eq:e></eq:nary>`;
    const boxed = `<eq:box><eq:e>${mathRun("i+1")}</eq:e></eq:box>`;
    const half = fraction(mathRun("1"), mathRun("2"));
    const compound = fraction(mathRun("a+b"), mathRun("2c"));
    const matrix = (first: string, second: string) =>
      `<eq:m><eq:mr><eq:e>${first && mathRun(first)}</eq:e><eq:e>${mathRun(second)}</eq:e></eq:mr>` +
      `<eq:mr><eq:e>${mathRun("4")}</eq:e><eq:e>${mathRun("5")}</eq:e></eq:mr></eq:m>`;
    const equations = (...rows: string[]) =>
      `<eq:eqArr><eq:eqArrPr><eq:ctrlPr/></eq:eqArrPr>${rows.map((row) => `<eq:e>${row && mathRun(row)}</eq:e>`).join("")}</eq:eqArr>`;
    const docxPath = NodePath.join(folder, "math.docx");
    await NodeFSP.writeFile(
      docxPath,
      storedZip({
        "word/document.xml":
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wps="urn:wps" xmlns:eq="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>' +
          "<w:p><w:r><w:t>Before </w:t><w:drawing><wps:wsp><wps:txbx><w:txbxContent><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Q1</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:txbxContent></wps:txbx></wps:wsp></w:drawing></w:r></w:p>" +
          `<w:p><w:r><w:t>Yield </w:t></w:r><eq:oMath>${half}${mathRun("; scale by ")}${compound}</eq:oMath></w:p>` +
          `<w:p><w:r><w:t>Add 2</w:t></w:r><eq:oMath>${half}</eq:oMath><w:r><w:t> cups</w:t></w:r></w:p>` +
          `<w:p><eq:oMath>${fraction(half, mathRun("3"))}${mathRun("; stack ")}${fraction(mathRun("n"), mathRun("k"), '<eq:fPr><eq:type eq:val="noBar"/></eq:fPr>')}</eq:oMath></w:p>` +
          `<w:p><eq:oMath>${fraction(mathRun("1"), mathRun("x"))}${mathRun("y vs ")}${fraction(mathRun("1"), mathRun("xy"))}</eq:oMath></w:p>` +
          `<w:p><eq:oMath xmlns:eq="urn:other">${half}</eq:oMath></w:p>` +
          `<w:p><eq:oMath>${mathRun("2")}<eq:rad><eq:radPr><eq:degHide/></eq:radPr><eq:deg>${mathRun("3")}</eq:deg><eq:e>${half}</eq:e></eq:rad></eq:oMath></w:p>` +
          `<w:p><eq:oMath>${power(mathRun("10"), mathRun("3"))}${mathRun(" vs 103")}</eq:oMath></w:p>` +
          `<w:p><eq:oMath><eq:sSub><eq:e>${mathRun("y")}</eq:e><eq:sub>${mathRun("t+1")}</eq:sub></eq:sSub>${mathRun("=")}<eq:sSub><eq:e>${mathRun("y")}</eq:e><eq:sub>${mathRun("t")}</eq:sub></eq:sSub>${mathRun("+1")}</eq:oMath></w:p>` +
          `<w:p><eq:oMath>${prescript(mathRun("C"), mathRun("6"), mathRun("14"))}${mathRun(" vs ")}${prescript(mathRun("C"), mathRun("6"), mathRun("12"))}</eq:oMath></w:p>` +
          `<w:p><eq:oMath>${mathRun("x vs ")}${accent("x", "&#x307;")}${mathRun(" vs ")}${accent("x", "&#x308;")}</eq:oMath></w:p>` +
          `<w:p><eq:oMath>${bar("x", "top")}${mathRun(" vs x vs ")}${bar("y")}</eq:oMath></w:p>` +
          `<w:p><eq:oMath><eq:func><eq:fName>${limit("Low", "lim", "n→∞")}</eq:fName><eq:e>${mathRun("a")}</eq:e></eq:func>${mathRun("=0")}</eq:oMath></w:p>` +
          `<w:p><eq:oMath>${apply("sin", mathRun("x"), "<eq:funcPr><eq:ctrlPr/></eq:funcPr>")}${mathRun(" vs sinx")}</eq:oMath></w:p>` +
          `<w:p><eq:oMath>${apply("cos", `<eq:d><eq:e>${mathRun("2x")}</eq:e></eq:d>`)}${mathRun(" vs ")}${apply("tan", mathRun("(θ)"))}</eq:oMath></w:p>` +
          `<w:p><eq:oMath>${mathRun("Signs: ")}${padding}${mathRun("42 vs ")}<eq:phant><eq:e>${mathRun("−")}</eq:e></eq:phant>${mathRun("42")}</eq:oMath></w:p>` +
          `<w:p><eq:oMath>${series("∏", boxed)}${mathRun(" vs ")}${series("∑")}${mathRun("+1")}</eq:oMath></w:p>` +
          `<w:p><eq:oMath>${matrix("1", "23")}</eq:oMath></w:p>` +
          `<w:p><eq:oMath>${mathRun("2")}<eq:d><eq:e>${mathRun("3+4")}</eq:e></eq:d>${mathRun(" vs 23+4")}</eq:oMath></w:p>` +
          `<w:p><eq:oMath>${equations("x+y=5", "x−y=1")}</eq:oMath></w:p>` +
          '<w:p><w:r><w:t>log</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>2</w:t></w:r>' +
          '<w:r><w:t>16 = 4; 10</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>-3</w:t></w:r></w:p>' +
          '<w:p><w:r><w:t>Ca</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>2+</w:t></w:r><w:r><w:t> and SO</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>4</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>2−</w:t></w:r></w:p>' +
          "</w:body></w:document>",
      }),
    );
    const docxExtracted = await extractDocumentText(docxPath, ".docx");
    expect(docxExtracted).toContain("Before \nItem\tQ1");
    expect(docxExtracted).toContain(
      "Yield 1/2; scale by (a+b)/(2c)\nAdd 2 1/2 cups\n(1/2)/3; stack (n, k)\n1/x y vs 1/xy\n12\n2 sqrt(1/2)\n10^3 vs 103\ny_(t+1)=y_t+1\n{}_6^14 C vs {}_6^12 C\nx vs x\u0307 vs x\u0308\nx\u0305 vs x vs y\u0332\nlim_(n→∞) a=0\nsin(x) vs sinx\ncos(2x) vs tan(θ)\nSigns: 42 vs −42\n∏_(i=1)^4 (i+1) vs ∑_(i=1)^4 i+1\n[[1, 23], [4, 5]]\n2(3+4) vs 23+4\nx+y=5; x−y=1\nlog₂16 = 4; 10⁻³\nCa²⁺ and SO₄²⁻",
    );

    const pptxPath = NodePath.join(folder, "math.pptx");
    await NodeFSP.writeFile(
      pptxPath,
      storedZip({
        "ppt/presentation.xml":
          '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="a"/></p:sldIdLst></p:presentation>',
        "ppt/_rels/presentation.xml.rels":
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
        "ppt/slides/slide1.xml":
          '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:eq="http://purl.oclc.org/ooxml/officeDocument/math"><p:cSld><p:spTree><p:sp><p:txBody>' +
          '<a:p><a:r><a:t>10</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>6</a:t></a:r><a:r><a:t> vs 106 requests</a:t></a:r></a:p>' +
          '<a:p><a:r><a:t>10</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>−</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>3</a:t></a:r><a:r><a:t> vs 10−3</a:t></a:r></a:p>' +
          '<a:p><a:r><a:t>Ca</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>2+</a:t></a:r></a:p>' +
          '<a:p><a:r><a:t>10</a:t></a:r><a:r><a:rPr baseline="-25000"/><a:t>2</a:t></a:r><a:r><a:t> vs 102</a:t></a:r></a:p>' +
          `<a:p><a:r><a:t>Scale by </a:t></a:r><eq:oMath>${compound}</eq:oMath></a:p>` +
          `<a:p><eq:oMath>${power(mathRun("2"), half)}${mathRun("x")}</eq:oMath></a:p>` +
          `<a:p><eq:oMath><eq:sSubSup><eq:e>${mathRun("x")}</eq:e><eq:sub>${mathRun("i")}</eq:sub><eq:sup>${mathRun("2")}</eq:sup></eq:sSubSup></eq:oMath></a:p>` +
          `<a:p><eq:oMath><eq:sSubSup><eq:e>${mathRun("x")}</eq:e><eq:sub>${padding}</eq:sub><eq:sup>${mathRun("2")}</eq:sup></eq:sSubSup></eq:oMath></a:p>` +
          `<a:p><eq:oMath>${prescript(mathRun("T+U"), padding, mathRun("2j+1"))}</eq:oMath></a:p>` +
          `<a:p><eq:oMath>${accent("x+y")}${mathRun(" vs ")}${accent("x", "&#x20D7;")}</eq:oMath></a:p>` +
          `<a:p><eq:oMath>${bar("x+y", "top")}${mathRun(" vs x+y")}</eq:oMath></a:p>` +
          `<a:p><eq:oMath>${limit("Low", "max", "x∈S")}${mathRun(" vs ")}${limit("Upp", "y", "2")}</eq:oMath></a:p>` +
          `<a:p><eq:oMath>${apply("exp", mathRun("x") + mathRun("+") + mathRun("y"))}${mathRun(" vs ")}${apply("sin", apply("cos", mathRun("x")))}</eq:oMath></a:p>` +
          `<a:p><eq:oMath><eq:nary><eq:sub>${mathRun("0")}</eq:sub><eq:sup>${mathRun("1")}</eq:sup><eq:e>${mathRun("x")}</eq:e></eq:nary></eq:oMath></a:p>` +
          `<a:p><eq:oMath>${matrix("", "123")}</eq:oMath></a:p>` +
          '<a:p><eq:oMath><eq:d><eq:dPr><eq:begChr eq:val="["/><eq:sepChr eq:val=","/><eq:endChr eq:val=")"/></eq:dPr>' +
          `<eq:e>${mathRun("0")}</eq:e><eq:e>${mathRun("1")}</eq:e></eq:d></eq:oMath></a:p>` +
          `<a:p><eq:oMath>${equations("2x=4", "", "y=3x")}</eq:oMath></a:p>` +
          `<a:p><eq:oMath><eq:rad><eq:deg>${mathRun("3")}</eq:deg><eq:e>${mathRun("125")}</eq:e></eq:rad></eq:oMath></a:p>` +
          `<a:p><eq:oMath>${fraction(mathRun("1"), mathRun("𝑥"))}${mathRun("𝑦 vs ")}${fraction(mathRun("1"), mathRun("𝑥𝑦"))}</eq:oMath></a:p></p:txBody></p:sp>` +
          '<p:pic><p:nvPicPr><p:cNvPr id="3" name="Delivery trend" descr="Weekly deliveries rose from 22 to 31"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr></p:pic>' +
          '<p:pic><p:nvPicPr><p:cNvPr id="4" name="Hidden chart" descr="Hidden numbers" hidden="1"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr></p:pic>' +
          '<p:pic><p:nvPicPr><p:cNvPr id="5" name="Separator" descr="Only decoration"><a:extLst><a:ext uri="{C183D7F6-B498-43B3-948B-1728B52AA6E4}"><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst></p:cNvPr><p:cNvPicPr/><p:nvPr/></p:nvPicPr></p:pic>' +
          '<p:pic><p:nvPicPr><p:cNvPr id="6" name="UnnamedImage.png"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr></p:pic></p:spTree></p:cSld></p:sld>',
      }),
    );
    const pptxExtracted = await extractDocumentText(pptxPath, ".pptx");
    expect(pptxExtracted).toContain(
      "10⁶ vs 106 requests\n10⁻³ vs 10−3\nCa²⁺\n10₂ vs 102\nScale by (a+b)/(2c)\n2^(1/2) x\nx_i^2\nx^2\n{}^(2j+1) (T+U)\naccent[◌\u0302](x+y) vs x\u20D7\naccent[◌\u0305](x+y) vs x+y\nmax_(x∈S) vs y^2\nexp(x+y) vs sin(cos(x))\n∫_0^1 x\n[[, 123], [4, 5]]\n[0,1)\n2x=4; y=3x\nroot[3](125)\n1/𝑥 𝑦 vs 1/𝑥𝑦\nWeekly deliveries rose from 22 to 31",
    );
    for (const absent of ["Hidden numbers", "Only decoration", "UnnamedImage.png"]) {
      expect(pptxExtracted).not.toContain(absent);
    }
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("preserves MathML fractions in EPUB attachments", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-epub-math-"));
  try {
    const path = NodePath.join(folder, "math.epub");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "META-INF/container.xml":
          '<container><rootfiles><rootfile full-path="OEBPS/book.opf"/></rootfiles></container>',
        "OEBPS/book.opf":
          '<package><manifest><item id="b" href="b.xhtml"/></manifest><spine><itemref idref="b"/></spine></package>',
        "OEBPS/b.xhtml":
          "<!DOCTYPE html><html><body>" +
          '<p>Use <math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mfrac><mn>1</mn><mn>2</mn></mfrac><annotation encoding="application/x-tex">\\frac{1}{2}</annotation></semantics></math> cup per batch.</p>' +
          '<p>Add <m:math xmlns:m="http://www.w3.org/1998/Math/MathML"><m:mn>2</m:mn><m:mfrac><m:mrow><m:mn>1</m:mn></m:mrow><m:mrow><m:mi>x</m:mi><m:mo>+</m:mo><m:mn>4</m:mn></m:mrow></m:mfrac><m:mtext>kg</m:mtext></m:math>.</p>' +
          '<p>Choose <math xmlns="http://www.w3.org/1998/Math/MathML"><mo>(</mo><mfrac linethickness="0"><mi>n</mi><mi>k</mi></mfrac><mo>)</mo></math> ways.</p>' +
          "<p>10<sup>6</sup> vs 106, 10<sup>−<em>3</em></sup>, log<sub>2</sub>16 = 4, Ca<sup>2+</sup></p>" +
          '<table><tr><th>A = <math xmlns="http://www.w3.org/1998/Math/MathML"><mo>(</mo><mtable>' +
          "<mtr><mtd><mn>1</mn></mtd><mtd><mn>2</mn></mtd></mtr>" +
          "<mtr><mtd/><mtd><mn>3</mn></mtd></mtr></mtable><mo>)</mo></math></th>" +
          '<td><math xmlns="http://www.w3.org/1998/Math/MathML"><mtable>' +
          "<mtr><mtd><mtext>1 2</mtext></mtd><mtd><mtext>1, 2</mtext></mtd></mtr>" +
          "<mtr><mtd><mtext>&quot;1, 2&quot;</mtext></mtd>" +
          "<mtd><mtext>A, </mtext><mtable><mtr><mtd><mtext>1, 2</mtext></mtd>" +
          "<mtd><mn>3</mn></mtd></mtr></mtable></mtd></mtr></mtable></math></td></tr></table>" +
          '<p>Changes: <math xmlns="http://www.w3.org/1998/Math/MathML"><mphantom><mo>−</mo></mphantom><mn>42</mn><mo>,</mo><mo>−</mo><mn>42</mn><mphantom><mn>0</mn></mphantom><mn>7</mn></math>.</p>' +
          '<p>Padded scripts: <math xmlns="http://www.w3.org/1998/Math/MathML">' +
          "<msubsup><mi>x</mi><mphantom><mn>1</mn></mphantom><mn>2</mn></msubsup><mo>+</mo>" +
          "<msubsup><mi>x</mi><mi>i</mi><mphantom><mn>2</mn></mphantom></msubsup><mo>+</mo>" +
          "<msup><mi>f</mi><mrow><mphantom><mn>1</mn></mphantom><mo>′</mo></mrow></msup></math>.</p>" +
          '<p><math xmlns="http://www.w3.org/1998/Math/MathML"><mtable><mtr>' +
          "<mtd><mtext>1; 2</mtext></mtd><mtd><mo>[</mo><mi>empty</mi><mo>]</mo>" +
          '<mtext><script xmlns="http://www.w3.org/1999/xhtml">x</script></mtext></mtd></mtr>' +
          "<mtr><mtd><mn>1</mn></mtd><mtd><mn>23</mn></mtd></mtr>" +
          "<mtr><mtd><mn>4</mn></mtd><mtd/></mtr></mtable></math></p>" +
          '<p>Capacity: <math xmlns="http://www.w3.org/1998/Math/MathML"><msup><mn>2</mn><mn>10</mn></msup></math> values.</p>' +
          '<p>Scale: <math xmlns="http://www.w3.org/1998/Math/MathML"><msup><mn>2</mn><mfrac><mn>1</mn><mn>2</mn></mfrac></msup><mi>x</mi></math>.</p>' +
          '<p>Slope: <math xmlns="http://www.w3.org/1998/Math/MathML"><msup><mi>f</mi><mo>′</mo></msup><mo>(</mo><mi>x</mi><mo>+</mo><mn>1</mn><msup><mo>)</mo><mn>2</mn></msup></math>.</p>' +
          '<p>Length: <math xmlns="http://www.w3.org/1998/Math/MathML"><mn>2</mn><msqrt><mi>x</mi><mo>+</mo><mn>1</mn></msqrt></math>.</p>' +
          '<p>Side: <math xmlns="http://www.w3.org/1998/Math/MathML"><mroot><mn>125</mn><mn>3</mn></mroot></math>.</p>' +
          '<p>Sequence: <math xmlns="http://www.w3.org/1998/Math/MathML"><msub><mi>a</mi><mrow><mi>i</mi><mo>+</mo><mn>1</mn></mrow></msub><mo>=</mo><msub><mi>a</mi><mi>i</mi></msub><mo>+</mo><mn>1</mn></math>.</p>' +
          '<p>Series: <math xmlns="http://www.w3.org/1998/Math/MathML">' +
          "<munderover><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mn>234</mn></munderover><mi>i</mi>" +
          "<mo>+</mo><munder><mo>∏</mo><mi>k</mi></munder><mover><mi>x</mi><mo>→</mo></mover>" +
          '<mo>+</mo><mover accent="TRUE"><mo>∫</mo><mo>¯</mo></mover></math>.</p>' +
          '<p>Functions: <math xmlns="http://www.w3.org/1998/Math/MathML">' +
          '<msub><mrow><mi mathvariant="normal">log</mi><mo>&#8289;</mo></mrow><mn>2</mn></msub><mi>n</mi><mo>+</mo>' +
          '<msup><mrow><mi mathvariant="normal">sin</mi><mo>&#8289;</mo></mrow><mn>2</mn></msup><mi>x</mi></math>.</p>' +
          '<p>Terms: <math xmlns="http://www.w3.org/1998/Math/MathML"><msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup><mo>+</mo><msub><mi>x</mi><msup><mi>i</mi><mn>2</mn></msup></msub></math>.</p>' +
          "</body></html>",
      }),
    );
    const extracted = await extractDocumentText(path, ".epub");
    expect(extracted).toContain("Use 1/2 cup per batch.");
    expect(extracted).toContain("Add 2 1/(x+4) kg.");
    expect(extracted).toContain("Choose (n, k) ways.");
    expect(extracted).toContain("10⁶ vs 106, 10⁻³, log₂16 = 4, Ca²⁺");
    expect(extracted).toContain(
      'A = (1, 2; [empty], 3)\t1 2, "1, 2"; """1, 2""", "A, (""1, 2"", 3)"',
    );
    expect(extracted).toContain("Changes: 42,−42 7.");
    expect(extracted).toContain("Padded scripts: x^2+x_i+f′.");
    expect(extracted).toContain('"1; 2"\t"[empty]"; 1\t23; 4\t[empty]');
    expect(extracted).toContain("Capacity: 2^10 values.");
    expect(extracted).toContain("Scale: 2^(1/2) x.");
    expect(extracted).toContain("Slope: f′(x+1)^2.");
    expect(extracted).toContain("Length: 2 sqrt(x+1).");
    expect(extracted).toContain("Side: root[3](125).");
    expect(extracted).toContain("Sequence: a_(i+1)=a_i+1.");
    expect(extracted).toContain("Series: ∑_(i=1)^234 i+∏_k x→+∫¯.");
    expect(extracted).toContain("Functions: log\u2061_2 n+sin\u2061^2 x.");
    expect(extracted).toContain("Terms: x_i^2+x_(i^2).");
    expect(extracted).not.toContain("\\frac{1}{2}");
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps RTF table headers aligned when the first cell is empty", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-rtf-empty-cell-"));
  try {
    const emptyLead = NodePath.join(folder, "leading-empty-cell.rtf");
    await NodeFSP.writeFile(
      emptyLead,
      String.raw`{\rtf1\ansi\trowd\cellx2000\cellx4000\cellx6000\pard\intbl\cell Q1\cell Q2\cell\row\trowd\cellx2000\cellx4000\cellx6000\pard\intbl Revenue\cell 100\cell 200\cell\row}`,
    );
    expect(await extractDocumentText(emptyLead, ".rtf")).toBe("\tQ1\tQ2\t\nRevenue\t100\t200");

    const nested = NodePath.join(folder, "nested-table.rtf");
    await NodeFSP.writeFile(
      nested,
      String.raw`{\rtf1\ansi\trowd\cellx4000\cellx8000\pard\intbl\itap2 A\nestcell B\nestcell{\*\nesttableprops\trowd\cellx2000\cellx4000\nestrow}\cell Outer\cell\row\pard Done\par}`,
    );
    expect(await extractDocumentText(nested, ".rtf")).toBe("A B\tOuter\t\nDone");
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("preserves numeric superscripts in ODT attachments", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-odt-sup-"));
  try {
    const path = NodePath.join(folder, "doc.odt");
    const odtSalesTable =
      "<table:table><table:table-row><table:table-cell><text:p>Item</text:p></table:table-cell><table:table-cell><text:p>Q1</text:p></table:table-cell><table:table-cell><text:p>Q2</text:p></table:table-cell></table:table-row>" +
      "<table:table-row><table:table-cell><text:p>Revenue</text:p></table:table-cell><table:table-cell><text:p>100</text:p></table:table-cell><table:table-cell><text:p>200</text:p></table:table-cell></table:table-row></table:table>";
    await NodeFSP.writeFile(
      path,
      storedZip({
        "content.xml":
          '<office:document-content xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">' +
          '<office:automatic-styles><style:style style:name="Raised" style:family="text"><style:text-properties style:text-position="super 58%"/></style:style>' +
          '<style:style style:name="Shift" style:family="text"><style:text-properties style:text-position="33% 80%"/></style:style>' +
          '<style:style style:name="Lowered" style:family="text"><style:text-properties style:text-position="sub 58%"/></style:style>' +
          '<style:style style:name="Drop" style:family="text"><style:text-properties style:text-position="-33% 58%"/></style:style>' +
          '<style:style style:name="Hidden" style:family="text"><style:text-properties text:display="none" style:text-position="super"/></style:style></office:automatic-styles>' +
          "<office:body><office:text>" +
          '<text:p>10<text:span text:style-name="Raised">3</text:span><text:span text:style-name="Hidden">4</text:span> L vs 103 L and 10<text:span text:style-name="Shift">−12</text:span> L, ' +
          '10<text:span text:style-name="Raised"><text:a>2</text:a></text:span> m and 10<text:span text:style-name="Raised">−</text:span><text:span text:style-name="Raised">6</text:span> m</text:p>' +
          '<text:p>log<text:span text:style-name="Lowered">2</text:span>16 = 4; H<text:span text:style-name="Drop">2</text:span>O; Ca<text:span text:style-name="Raised">2+</text:span></text:p>' +
          `<text:p>Before <draw:frame text:anchor-type="as-char"><draw:text-box><text:p>Sales</text:p>${odtSalesTable}<text:p>Net sales.</text:p></draw:text-box></draw:frame> after.</text:p>` +
          "</office:text></office:body></office:document-content>",
      }),
    );
    const extracted = await extractDocumentText(path, ".odt");
    expect(extracted).toContain(
      "10³ L vs 103 L and 10⁻¹² L, 10² m and 10⁻⁶ m\nlog₂16 = 4; H₂O; Ca²⁺",
    );
    expect(extracted).toContain("Before Sales\nItem\tQ1\tQ2\nRevenue\t100\t200\nNet sales. after.");
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("extracts a Word document whose caption after a figure holds a text box table", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-docx-caption-box-"));
  try {
    const path = NodePath.join(folder, "caption-text-box.docx");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "word/document.xml":
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wps="urn:wps"><w:body>' +
          '<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">' +
          '<wp:docPr descr="Sales chart"/>' +
          '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
          '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr descr="./icon.png"/></pic:nvPicPr></pic:pic>' +
          "</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>" +
          '<w:p><w:pPr><w:pStyle w:val="Caption"/></w:pPr><w:r><w:t>Sales chart</w:t></w:r>' +
          "<w:r><w:drawing><wps:wsp><wps:txbx><w:txbxContent>" +
          "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Q1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>" +
          "</w:txbxContent></wps:txbx></wps:wsp></w:drawing></w:r></w:p>" +
          "<w:p><w:r><w:t>Body text after figure.</w:t></w:r></w:p>" +
          "</w:body></w:document>",
      }),
    );
    const extracted = await extractDocumentText(path, ".docx");
    expect(extracted).toContain("Body text after figure.");
    expect(extracted).toContain("Item\tQ1");
    expect(extracted).not.toContain("[Skipped document part:");
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps separate SVG labels distinct in EPUB attachments", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-epub-svg-"));
  try {
    const path = NodePath.join(folder, "pier-map.epub");
    await NodeFSP.writeFile(
      path,
      storedZip({
        mimetype: "application/epub+zip",
        "META-INF/container.xml":
          '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        "OEBPS/book.opf":
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">' +
          '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">pier-map</dc:identifier><dc:title>Pier map</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>' +
          '<manifest><item id="ch" href="chart.xhtml" media-type="application/xhtml+xml"/><item id="map" href="map.svg" media-type="image/svg+xml"/><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/></manifest>' +
          '<spine><itemref idref="ch"/><itemref idref="map"/></spine></package>',
        "OEBPS/chart.xhtml":
          '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:s="http://www.w3.org/2000/svg"><head><title>Routes</title></head><body>' +
          "<p>Price: <s:svg><s:text>$</s:text></s:svg>5</p>" +
          '<figure><s:svg viewBox="0 0 200 70"><s:svg width="90" height="40"><s:text x="12" y="25">56</s:text><s:text x="72" y="25">78</s:text></s:svg><s:svg style="display:none!important"><s:text>hidden port</s:text></s:svg><s:g><s:text x="120" y="55">90</s:text></s:g></s:svg></figure></body></html>',
        "OEBPS/map.svg":
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 70">' +
          '<text x="12" y="25"><tspan>1</tspan><tspan>2</tspan></text><svg x="36" y="0" width="100" height="70"><text x="12" y="25">34</text><text x="52" y="25">56</text></svg><text x="120" y="55">78</text></svg>',
        "OEBPS/nav.xhtml":
          '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol><li><a href="chart.xhtml">Routes</a></li><li><a href="map.svg">Piers</a></li></ol></nav></body></html>',
      }),
    );
    expect(await extractDocumentText(path, ".epub")).toBe(
      "## Chapter 1\nPrice: $5\n56\n78\n90\n\n## Chapter 2\n12\n34\n56\n78",
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("omits picture file names saved as descriptions from ODP text", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-odp-pic-desc-"));
  try {
    const frame = (description: string) =>
      '<draw:frame draw:name="Picture 2"><draw:image xlink:href="Pictures/1.png"><text:p/></draw:image>' +
      `<svg:desc>${description}</svg:desc></draw:frame>`;
    const path = NodePath.join(folder, "picture-file-name.odp");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "content.xml":
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink">' +
          '<office:body><office:presentation><draw:page draw:name="page1">' +
          "<draw:frame><draw:text-box><text:p>Quarterly results</text:p></draw:text-box></draw:frame>" +
          frame("photo.png") +
          frame("Weekly deliveries rose from 22 to 31") +
          frame("File: Proposed budget for next year") +
          frame("/orders returns the current customer’s orders") +
          frame("See the revised wiring diagram in diagrams/flow.png") +
          "</draw:page></office:presentation></office:body></office:document-content>",
      }),
    );
    const extracted = await extractDocumentText(path, ".odp");
    expect(extracted).toContain("Quarterly results");
    expect(extracted).toContain("Weekly deliveries rose from 22 to 31");
    expect(extracted).toContain("File: Proposed budget for next year");
    expect(extracted).toContain("/orders returns the current customer’s orders");
    expect(extracted).toContain("See the revised wiring diagram in diagrams/flow.png");
    expect(extracted).not.toContain("photo.png");
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps raised and lowered digits in RTF attachments", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-rtf-scripts-"));
  try {
    const basic = NodePath.join(folder, "raised-and-lowered.rtf");
    await NodeFSP.writeFile(
      basic,
      String.raw`{\rtf1\ansi Area 10{\super 6} m, Ca{\super 2+}, H{\sub 2}O, x{\super n-1} and 10{\up6 -3}; E = mc\super 2\nosupersub  exactly\par}`,
    );
    expect(await extractDocumentText(basic, ".rtf")).toBe(
      "Area 10⁶ m, Ca²⁺, H₂O, xn-1 and 10⁻³; E = mc² exactly",
    );

    const libreOffice = NodePath.join(folder, "libreoffice-raised-and-lowered.rtf");
    await NodeFSP.writeFile(
      libreOffice,
      "{\\rtf1\\ansi Ca}{\\cs22\\super\r\n2+}{\r\n and H}{\\cs23\\sub\r\n2}{\r\nO, x}{\\cs22\\super\r\nn-1}\r\n\\par }",
    );
    expect(await extractDocumentText(libreOffice, ".rtf")).toBe("Ca²⁺ and H₂O, xn-1");

    const unicodeMinus = NodePath.join(folder, "word-unicode-minus.rtf");
    await NodeFSP.writeFile(
      unicodeMinus,
      String.raw`{\rtf1\ansi 10}{\super\insrsid1\charrsid1 \u8722\'2d}{\super 3}{, SO}{\sub 4}{\super 2\u8722\'2d}{, 10}{\super\loch\af59\hich\af59\dbch\af11\insrsid2490633\charrsid2490633 \loch\af59\dbch\af11\hich\f59 \u8722\'2d}{\super 6}{, 10}{\super\uc2\u8722\'81\'7c9}{, 10}{\super\uc0\u8722 7}{, x}{\super\u8722\'2dn}{, 10}{\super\uc0\u8722\'b5}{, 10}{\super\uc0\u8722\f0 3}{, 10}{\sub\uc0\u8722\b 3}{, 5 \u8722\'2d 3\par}`,
    );
    expect(await extractDocumentText(unicodeMinus, ".rtf")).toBe(
      "10⁻³, SO₄²⁻, 10⁻⁶, 10⁻⁹, 10⁻⁷, x−n, 10−µ, 10⁻³, 10₋₃, 5 − 3",
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps raised and lowered numbers in Excel attachments", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-xlsx-scripts-"));
  try {
    const path = NodePath.join(folder, "scripts.xlsx");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "xl/workbook.xml":
          '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Inventory_x000A_West&#x9;9" sheetId="1" r:id="a"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels":
          '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/><Relationship Id="s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>',
        "xl/sharedStrings.xml":
          "<sst><si><t>Lantern</t></si>" +
          '<si><r><rPr><sz val="10"/></rPr><t xml:space="preserve">Cells (×10</t></r><r><rPr><vertAlign val="superscript"/><sz val="10"/></rPr><t xml:space="preserve">6</t></r><r><rPr><sz val="10"/></rPr><t xml:space="preserve">) vs 106</t></r></si>' +
          '<si><r><t>H</t></r><r><rPr><vertAlign val="subscript"/></rPr><t>2</t></r><r><t>O, 1</t></r><r><rPr><vertAlign val="superscript"/></rPr><t>st</t></r></si></sst>',
        "xl/worksheets/a.xml":
          '<worksheet><row><c t="s"><v>0</v></c><c><f>SUM(11,22)</f><v>33</v></c></row>' +
          '<row><c t="s"><v>1</v></c><c t="s"><v>2</v></c></row></worksheet>',
      }),
    );
    expect(await extractDocumentText(path, ".xlsx")).toContain(
      "## Sheet: Inventory West 9\nLantern\t33\nCells (×10⁶) vs 106\tH₂O, 1st",
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("reads IPython JSON display values instead of the placeholder in notebook text", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ipynb-json-"));
  try {
    const path = NodePath.join(folder, "results.ipynb");
    const plain = "<IPython.core.display.JSON object>";
    const outputs = [
      { "text/plain": plain, "application/json": { results: [1, 2] } },
      { "text/plain": "Better summary", "application/json": { ignored: true } },
      { "application/json": false },
    ].map((data) => ({ output_type: "display_data", data, metadata: {} }));
    await NodeFSP.writeFile(
      path,
      JSON.stringify({ cells: [{ cell_type: "code", source: "display(results)", outputs }] }),
    );
    const extracted = await extractDocumentText(path, ".ipynb");
    expect(extracted).toContain('{"results":[1,2]}\nBetter summary\nfalse');
    expect(extracted).not.toContain(plain);
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("preserves Office Math group characters in Word and PowerPoint extracts", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-office-groupchr-"));
  try {
    const mathRun = (value: string) => `<eq:r><eq:t>${value}</eq:t></eq:r>`;
    const group = (base: string, properties = "") =>
      `<eq:groupChr>${properties}<eq:e>${mathRun(base)}</eq:e></eq:groupChr>`;
    const square = (base: string) =>
      `<eq:sSup><eq:e>${mathRun(base)}</eq:e><eq:sup>${mathRun("2")}</eq:sup></eq:sSup>`;
    const annotated = `<eq:limUpp><eq:e>${group("x+y", '<eq:groupChrPr><eq:chr eq:val="⏞"/><eq:pos eq:val="top"/><eq:vertJc eq:val="bot"/></eq:groupChrPr>')}</eq:e><eq:lim>${mathRun("sum")}</eq:lim></eq:limUpp>`;
    const cases = [
      [annotated, "(overbrace(x+y))^sum"],
      [group("a+b"), "underbrace(a+b)"],
      [
        group("A", '<eq:groupChrPr><eq:chr eq:val="→"/><eq:pos eq:val="top"/></eq:groupChrPr>'),
        "above[→](A)",
      ],
      [group("q", "<eq:groupChrPr><eq:chr/></eq:groupChrPr>"), "q"],
      [square("y"), "y^2"],
      [mathRun("(a+b") + square(")"), "(a+b)^2"],
      [mathRun("|x") + square("|"), "|x|^2"],
    ] as const;
    for (const extension of [".docx", ".pptx"] as const) {
      const word = extension === ".docx";
      const para = word ? "w:p" : "a:p";
      const body = cases
        .map(([source]) => `<${para}><eq:oMath>${source}</eq:oMath></${para}>`)
        .join("");
      const path = NodePath.join(folder, `groups${extension}`);
      await NodeFSP.writeFile(
        path,
        storedZip(
          word
            ? {
                "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:eq="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>${body}</w:body></w:document>`,
              }
            : {
                "ppt/presentation.xml":
                  '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="a"/></p:sldIdLst></p:presentation>',
                "ppt/_rels/presentation.xml.rels":
                  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
                "ppt/slides/slide1.xml": `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:eq="http://purl.oclc.org/ooxml/officeDocument/math"><p:cSld><p:spTree><p:sp><p:txBody>${body}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
              },
        ),
      );
      const expected = (word ? "" : "## Slide 1\n") + cases.map(([, text]) => text).join("\n");
      expect(await extractDocumentText(path, extension)).toBe(expected);
    }
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps cursor-style codes out of notebook extracts", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ipynb-cursor-"));
  try {
    const path = NodePath.join(folder, "cursor-shape.ipynb");
    const cursorStyle = "\u001b[2 q";
    const outputs = [
      { output_type: "stream", name: "stdout", text: ["\u001b[2", " qBuild passed\n"] },
      { output_type: "display_data", data: { "text/plain": "\u009b2 qReport ready\n" } },
      {
        output_type: "error",
        ename: "ValueError",
        evalue: "bad value",
        traceback: [cursorStyle + "Check input"],
      },
      { output_type: "stream", name: "stdout", text: "\u001b[32mExisting green text\u001b[0m" },
    ];
    await NodeFSP.writeFile(
      path,
      JSON.stringify({ cells: [{ cell_type: "code", source: "build()", outputs }] }),
    );
    const extracted = await extractDocumentText(path, ".ipynb");
    expect(extracted).toContain("Build passed");
    expect(extracted).toContain("Report ready");
    expect(extracted).toContain("ValueError: bad value");
    expect(extracted).toContain("Check input");
    expect(extracted).toContain("Existing green text");
    expect(extracted).not.toContain(" qBuild");
    expect(extracted).not.toContain(" qReport");
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps numbers raised or lowered by a Word character style", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-docx-char-style-"));
  try {
    const w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
    const run = (style: string, value: string, direct = "") =>
      `<w:r><w:rPr><w:rStyle w:val="${style}"/>${direct}</w:rPr><w:t>${value}</w:t></w:r>`;
    const plain = (value: string) => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`;
    const path = NodePath.join(folder, "character-style-scripts.docx");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "word/styles.xml":
          `<w:styles ${w}>` +
          '<w:style w:type="character" w:styleId="Superscript"><w:name w:val="Superscript"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>' +
          '<w:style w:type="character" w:styleId="Subscript"><w:name w:val="Subscript"/><w:rPr><w:vertAlign w:val="subscript"/></w:rPr></w:style>' +
          '<w:style w:type="character"><w:name w:val="Raised"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>' +
          '<w:style w:type="character" w:styleId="Emphasis"><w:name w:val="Emphasis"/><w:rPr><w:i/></w:rPr></w:style>' +
          "</w:styles>",
        "word/document.xml":
          `<w:document ${w}><w:body><w:p>` +
          `${plain("H")}${run("Subscript", "2")}${plain("O and x")}${run("Superscript", "2")}` +
          `${plain(", 10")}${run("Superscript", "4", '<w:vertAlign w:val="baseline"/>')}` +
          `${plain(" and 10")}${run("Subscript", "5", '<w:vertAlign w:val="superscript"/>')}` +
          `${plain(" and ")}${run("Superscript", "th")}${plain(" ")}${run("Emphasis", "6")}${plain(" and ")}${plain("123")}</w:p>` +
          '<w:p><w:r><w:drawing><wps:wsp xmlns:wps="urn:wps"><wps:txbx><w:txbxContent>' +
          `<w:p>${plain("CO")}${run("Subscript", "2")}</w:p>` +
          "</w:txbxContent></wps:txbx></wps:wsp></w:drawing></w:r></w:p>" +
          "</w:body></w:document>",
      }),
    );
    expect(await extractDocumentText(path, ".docx")).toBe(
      "H₂O and x², 104 and 10⁵ and th 6 and 123\nCO₂",
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps ODT formulas in document extracts", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-odt-formulas-"));
  try {
    const path = NodePath.join(folder, "formulas.odt");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "content.xml":
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:body><office:text>' +
          '<text:p>Energy is <draw:frame text:anchor-type="as-char"><draw:object xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="./Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/><draw:image xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="./ObjectReplacements/Object 1" xlink:type="simple"/></draw:frame> here.</text:p>' +
          '<text:p>Let <draw:frame text:anchor-type="as-char"><draw:object xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="././Object 2/" xlink:type="simple"/></draw:frame> be real, <draw:frame text:anchor-type="as-char"><draw:object xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="./Object 2"/></draw:frame> too.</text:p>' +
          '<text:p>Cost<text:note text:note-class="footnote"><text:note-citation>2</text:note-citation><text:note-body><text:p><draw:frame text:anchor-type="as-char"><draw:object xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="./Object 2"/></draw:frame></text:p></text:note-body></text:note></text:p>' +
          "</office:text></office:body></office:document-content>",
        "Object 1/content.xml":
          '<?xml version="1.0" encoding="UTF-8"?><math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><semantics><mrow><mrow><mi>E</mi><mo stretchy="false">=</mo><mi>m</mi></mrow><msup><mi>c</mi><mn>2</mn></msup></mrow><annotation encoding="StarMath 5.0">E = m {c} ^ {2}</annotation></semantics></math>',
        "Object 2/content.xml":
          '<?xml version="1.0" encoding="UTF-8"?><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mi>x</mi></mrow></semantics></math>',
      }),
    );
    const extracted = await extractDocumentText(path, ".odt");
    expect(extracted).toBe("Energy is E=m c^2 here.\nLet x be real, x too.\nCost[2: x]");
    expect(extracted).not.toContain("StarMath");
    expect(extracted).not.toContain("{c}");
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("separates numeric EPUB footnote markers from nearby text", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-epub-noteref-"));
  try {
    const path = NodePath.join(folder, "noteref.epub");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "META-INF/container.xml":
          '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
        "book.opf":
          '<package><manifest><item id="c1" href="c1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>',
        "c1.xhtml":
          '<html xmlns="http://www.w3.org/1999/xhtml"><body>' +
          '<p xmlns:book="http://www.idpf.org/2007/ops">Stock: 12<a book:type="noteref" href="#note">1</a>; Remaining: 45<a role="doc-noteref" href="#note"><em>2</em></a>; SKU: 12<a href="#note">3</a>; See <a book:type="noteref" href="#note">note A</a>.</p>' +
          '<aside id="note">Restock Monday.</aside>' +
          "</body></html>",
      }),
    );
    expect(await extractDocumentText(path, ".epub")).toBe(
      "## Chapter 1\nStock: 12[1]; Remaining: 45[2]; SKU: 123; See note A.\nRestock Monday.",
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps a PowerPoint charge sign raised when it is its own run", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-pptx-charge-sign-"));
  try {
    const path = NodePath.join(folder, "charge.pptx");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "ppt/presentation.xml":
          '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="a"/></p:sldIdLst></p:presentation>',
        "ppt/_rels/presentation.xml.rels":
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
        "ppt/slides/slide1.xml":
          '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody>' +
          '<a:p><a:r><a:t>Fe</a:t></a:r><a:r><a:rPr baseline="33000"/><a:t>3</a:t></a:r><a:r><a:rPr baseline="33000"/><a:t>+</a:t></a:r></a:p>' +
          '<a:p><a:r><a:t>Na</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>+</a:t></a:r></a:p>' +
          "</p:txBody></p:sp></p:spTree></p:cSld></p:sld>",
      }),
    );
    expect(await extractDocumentText(path, ".pptx")).toBe("## Slide 1\nFe³⁺\nNa⁺");
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps left scripts in EPUB MathML equations", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-epub-multiscripts-"));
  try {
    const path = NodePath.join(folder, "multiscripts.epub");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "META-INF/container.xml":
          '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
        "book.opf":
          '<package><manifest><item id="c1" href="c1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>',
        "c1.xhtml":
          '<html xmlns="http://www.w3.org/1999/xhtml"><body>' +
          '<p>Isotope: <math xmlns="http://www.w3.org/1998/Math/MathML"><mmultiscripts><mrow><mi mathvariant="normal">C</mi></mrow><mprescripts/><mn>6</mn><mn>14</mn></mmultiscripts></math>, sum <math xmlns="http://www.w3.org/1998/Math/MathML"><mmultiscripts><mo>∑</mo><mprescripts/><mi>b</mi><mi>a</mi></mmultiscripts></math>, tensor <math xmlns="http://www.w3.org/1998/Math/MathML"><mmultiscripts><mi>R</mi><mi>i</mi><none/><none/><mi>j</mi></mmultiscripts></math>.</p>' +
          "</body></html>",
      }),
    );
    expect(await extractDocumentText(path, ".epub")).toBe(
      "## Chapter 1\nIsotope: {}_6^14 C, sum {}_b^a ∑, tensor R_i^j.",
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps EPUB SVG diagram labels apart outside figures", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-epub-svg-div-"));
  try {
    const path = NodePath.join(folder, "svg-div.epub");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "META-INF/container.xml":
          '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
        "book.opf":
          '<package><manifest><item id="c1" href="c1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>',
        "c1.xhtml":
          '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:s="http://www.w3.org/2000/svg"><body>' +
          "<p>Price: <s:svg><s:text>$</s:text></s:svg>5</p>" +
          '<div><s:svg viewBox="0 0 200 40"><s:text x="12" y="25">34</s:text><s:text x="72" y="25">12</s:text></s:svg></div>' +
          "</body></html>",
      }),
    );
    expect(await extractDocumentText(path, ".epub")).toBe("## Chapter 1\nPrice: $5\n34\n12");
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps MathML accents distinct from EPUB equation limits", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-epub-mathml-accents-"));
  try {
    const path = NodePath.join(folder, "accents.epub");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "META-INF/container.xml":
          '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
        "book.opf":
          '<package><manifest><item id="c1" href="c1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>',
        "c1.xhtml":
          '<html xmlns="http://www.w3.org/1999/xhtml"><body>' +
          '<p>Series: <math xmlns="http://www.w3.org/1998/Math/MathML">' +
          "<munderover><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mn>234</mn></munderover><mi>i</mi>" +
          "<mo>+</mo><munder><mo>∏</mo><mi>k</mi></munder><mover><mi>x</mi><mo>→</mo></mover>" +
          "<mo>+</mo><mover><mo>∫</mo><mo>¯</mo></mover>" +
          '<mo>+</mo><mover accent="false"><mo>∫</mo><mo accent="true">¯</mo></mover>' +
          '<mo>+</mo><mover><mo>∫</mo><mstyle accent="false"><mo>¯</mo></mstyle></mover>' +
          "<mo>+</mo><mover><mo>∫</mo><mo>′</mo></mover>" +
          "<mo>+</mo><munderover><mo>∑</mo><mi>i</mi><mo>′</mo></munderover>" +
          "<mo>+</mo><msup><mstyle><mi>x</mi></mstyle><mn>2</mn></msup>" +
          "<mo>+</mo><munder><mstyle><mo>∫</mo></mstyle><mn>2</mn></munder>" +
          '<mo>+</mo><mover><mo movablelimits="true">∑</mo><mo>¯</mo></mover>' +
          '<mo>+</mo><munderover accent="TRUE"><mo>∫</mo><mn>0</mn><mo accent="false">¯</mo></munderover></math>.</p>' +
          "</body></html>",
      }),
    );
    expect(await extractDocumentText(path, ".epub")).toBe(
      "## Chapter 1\nSeries: ∑_(i=1)^234 i+∏_k x→+∫¯+∫^¯+∫^(¯)+∫′+∑_i′+(x)^2+∫2+∑^¯+∫¯_0.",
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps spaced numbers distinct in EPUB and ODT equations", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-epub-mspace-"));
  try {
    const path = NodePath.join(folder, "mspace.epub");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "META-INF/container.xml":
          '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
        "book.opf":
          '<package><manifest><item id="c1" href="c1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>',
        "c1.xhtml":
          '<html xmlns="http://www.w3.org/1999/xhtml"><body>' +
          '<p>Rows: <math xmlns="http://www.w3.org/1998/Math/MathML">' +
          '<mn>1</mn><mspace width="1.0em"/><mn>23</mn><mo>≠</mo>' +
          '<mn>12</mn><mspace width="thinmathspace"/><mn>3</mn><mo>≠</mo>' +
          '<mn>1</mn><mspace width="1vw"/><mn>.5</mn><mo>≠</mo>' +
          '<mn>1.</mn><mspace width="1em"/><mn>5</mn><mo>≠</mo>' +
          '<mn>1</mn><mspace width="0em"/><mn>2</mn><mspace width="-0.167em"/><mn>3</mn></math>.</p>' +
          "</body></html>",
      }),
    );
    expect(await extractDocumentText(path, ".epub")).toBe(
      "## Chapter 1\nRows: 1 23≠12 3≠1 .5≠1. 5≠123.",
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps ODP formulas in document extracts", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-odp-formulas-"));
  try {
    const path = NodePath.join(folder, "formulas.odp");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "content.xml":
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"><office:body><office:presentation><draw:page draw:name="Slide 1">' +
          '<draw:custom-shape draw:name="Visible"><text:p>Visible slide text</text:p></draw:custom-shape>' +
          '<draw:frame xmlns:xlink="http://www.w3.org/1999/xlink"><draw:object xlink:href="./Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"><loext:p xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0"/></draw:object><draw:image xlink:href="./ObjectReplacements/Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>' +
          '<presentation:notes><draw:frame presentation:class="notes"><draw:text-box><text:p>Speaker notes</text:p></draw:text-box></draw:frame></presentation:notes>' +
          "</draw:page></office:presentation></office:body></office:document-content>",
        "Object 1/content.xml":
          '<?xml version="1.0" encoding="UTF-8"?><math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><semantics><mrow><mrow><mi>E</mi><mo stretchy="false">=</mo><mi>m</mi></mrow><msup><mi>c</mi><mn>2</mn></msup></mrow><annotation encoding="StarMath 5.0">E = m c^2</annotation></semantics></math>',
      }),
    );
    const extracted = await extractDocumentText(path, ".odp");
    expect(extracted).toBe("## Slide 1\nVisible slide text\nE=m c^2\n\nNotes:\nSpeaker notes");
    expect(extracted).not.toContain("StarMath");
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps task list checkboxes in EPUB text", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-epub-checkboxes-"));
  try {
    const path = NodePath.join(folder, "tasks.epub");
    await NodeFSP.writeFile(
      path,
      storedZip({
        mimetype: "application/epub+zip",
        "META-INF/container.xml":
          '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="EPUB/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        "EPUB/content.opf":
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">' +
          '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">tasks</dc:identifier><dc:title>Tasks</dc:title><dc:language>en</dc:language></metadata>' +
          '<manifest><item id="ch" href="text/ch001.xhtml" media-type="application/xhtml+xml"/></manifest>' +
          '<spine><itemref idref="ch"/></spine></package>',
        "EPUB/text/ch001.xhtml":
          '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Tasks</title></head><body>' +
          '<ul class="task-list"><li><label><input type="checkbox" />Book the venue</label></li>' +
          '<li><label><input type="checkbox" checked="" />Send invites</label></li></ul>' +
          '<p>Agree <input type="text" value="x" /> and <input type="radio" /><input type="checkbox" style="visibility: hidden" /> stay as before.</p></body></html>',
      }),
    );
    expect(await extractDocumentText(path, ".epub")).toBe(
      "## Chapter 1\n☐ Book the venue\n☒ Send invites\nAgree  and  stay as before.",
    );
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it("keeps styled superscripts and drops hidden spans in Calc attachments", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ods-scripts-"));
  try {
    const path = NodePath.join(folder, "cargo.ods");
    await NodeFSP.writeFile(
      path,
      storedZip({
        "content.xml":
          '<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">' +
          '<office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="super 58%"/></style:style>' +
          '<style:style style:name="T2" style:family="text"><style:text-properties text:display="none"/></style:style></office:automatic-styles>' +
          '<table:table table:name="Cargo&#xD;&#xA;East"><table:table-row><table:table-cell><text:p>Violet</text:p></table:table-cell><table:table-cell office:value="19"/>' +
          '<table:table-cell><text:p>10<text:span text:style-name="T1">6</text:span><text:span text:style-name="T2">Draft</text:span> m</text:p></table:table-cell></table:table-row><table:table-row table:number-rows-repeated="1048575"><table:table-cell/></table:table-row></table:table>' +
          '<table:table table:name="Second"><table:table-row><table:table-cell><text:p>South</text:p></table:table-cell></table:table-row></table:table>' +
          "</office:document>",
      }),
    );
    const extracted = await extractDocumentText(path, ".ods");
    expect(extracted).toContain("## Sheet: Cargo East\nViolet\t19\t10⁶ m");
    expect(extracted).toContain("## Sheet: Second\nSouth");
    expect(extracted).not.toContain("Draft");
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});
