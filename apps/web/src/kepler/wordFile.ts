import { base64Bytes } from "../lib/base64";

const escapeXml = (text: string) =>
  text
    // XML 1.0 has no form for these, so Word rejects the file.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

function runs(text: string, bold = false, italic = false): string {
  const inline =
    /\\([\\`*_{}[\]()#+\-.!|<>])|\*\*(?=\S)(.+?)(?<=\S)\*\*|\*(?=[^\s*])([^*]*[^\s*])\*/gu;
  let xml = "";
  let plain = "";
  let at = 0;
  const style = (bold ? "<w:b/>" : "") + (italic ? "<w:i/>" : "");
  const emit = () => {
    if (plain)
      xml += `<w:r>${style && `<w:rPr>${style}</w:rPr>`}<w:t xml:space="preserve">${escapeXml(plain)}</w:t></w:r>`;
    plain = "";
  };
  for (const match of text.matchAll(inline)) {
    plain += text.slice(at, match.index);
    at = match.index + match[0].length;
    if (match[1] !== undefined) {
      plain += match[1];
      continue;
    }
    emit();
    xml += match[2] !== undefined ? runs(match[2], true, italic) : runs(match[3]!, bold, true);
  }
  plain += text.slice(at);
  emit();
  return xml;
}
const paragraph = (text: string, properties = "") =>
  `<w:p>${properties && `<w:pPr>${properties}</w:pPr>`}${runs(text)}</w:p>`;
const cells = (row: string) =>
  row
    .trim()
    .replace(/^\||(?<!\\)\|$/gu, "")
    .split(/(?<!\\)\|/u)
    .map((cell) => cell.trim());
const tableRule = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/u;

function body(markdown: string) {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  const blocks: string[] = [];
  const starts: string[] = [];
  let text: string[] = [];
  let numbered = false;
  const flush = () => {
    if (text.length) blocks.push(paragraph(text.join(" ")));
    text = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const heading = /^(#{1,6})\s+(.*?)\s*#*$/u.exec(line);
    const item = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/u.exec(line);
    if (!line.trim()) {
      flush();
      // A blank line between items keeps one list; anything else after it starts a new one.
      if (!/^\s*\d+[.)]\s/u.test(lines[i + 1] ?? "")) numbered = false;
    } else if (heading) {
      flush();
      numbered = false;
      blocks.push(paragraph(heading[2]!, `<w:pStyle w:val="Heading${heading[1]!.length}"/>`));
    } else if (line.includes("|") && tableRule.test(lines[i + 1] ?? "")) {
      flush();
      const rows = [cells(line)];
      for (i += 2; i < lines.length && lines[i]!.includes("|"); i++) rows.push(cells(lines[i]!));
      i--;
      const width = rows[0]!.length;
      blocks.push(
        `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${"<w:gridCol/>".repeat(width)}</w:tblGrid>${rows
          .map(
            (row, n) =>
              `<w:tr>${Array.from({ length: width }, (_, c) => `<w:tc>${paragraph(n || !row[c] ? (row[c] ?? "") : `**${row[c]}**`)}</w:tc>`).join("")}</w:tr>`,
          )
          .join("")}</w:tbl>`,
        // Word joins two tables that touch.
        "<w:p/>",
      );
    } else if (item) {
      flush();
      const level = Math.min(Math.floor(item[1]!.length / 2), 8);
      if (item[3] && !numbered) starts.push(item[3]);
      if (item[3]) numbered = true;
      const list = item[2] ? 1 : starts.length + 1;
      blocks.push(
        paragraph(
          item[4]!,
          `<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${list}"/></w:numPr>`,
        ),
      );
    } else if (/^\s*>/u.test(line)) {
      flush();
      blocks.push(paragraph(line.replace(/^\s*>\s?/u, ""), '<w:pStyle w:val="Quote"/>'));
    } else text.push(line.trim());
  }
  flush();
  return { xml: blocks.join(""), starts };
}

const word = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const style = (id: string, name: string, rest: string) =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/>${rest}</w:style>`;
const styles = `${xml}<w:styles ${word}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:sz w:val="24"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${[
  32, 28, 26, 24, 24, 24,
]
  .map((size, i) =>
    style(
      `Heading${i + 1}`,
      `heading ${i + 1}`,
      `<w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="${i}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr>`,
    ),
  )
  .join(
    "",
  )}${style("ListParagraph", "List Paragraph", '<w:pPr><w:contextualSpacing/><w:ind w:left="720"/></w:pPr>')}${style("Quote", "Quote", '<w:pPr><w:ind w:left="720" w:right="720"/></w:pPr><w:rPr><w:i/></w:rPr>')}<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>${[
  "top",
  "left",
  "bottom",
  "right",
  "insideH",
  "insideV",
]
  .map((edge) => `<w:${edge} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`)
  .join("")}</w:tblBorders></w:tblPr></w:style></w:styles>`;

function numbering(starts: string[]) {
  const levels = (format: string, label: (level: number) => string) =>
    Array.from(
      { length: 9 },
      (_, i) =>
        `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${label(i)}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 * (i + 1)}" w:hanging="360"/></w:pPr></w:lvl>`,
    ).join("");
  return `${xml}<w:numbering ${word}><w:abstractNum w:abstractNumId="0">${levels("bullet", () => "•")}</w:abstractNum><w:abstractNum w:abstractNumId="1">${levels("decimal", (i) => `%${i + 1}.`)}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${starts
    .map(
      (start, i) =>
        `<w:num w:numId="${i + 2}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="${start}"/></w:lvlOverride></w:num>`,
    )
    .join("")}</w:numbering>`;
}

/** A plain manuscript in Word's own heading, list and table styles, as base64. */
export async function wordFromMarkdown(markdown: string): Promise<string> {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  const content = body(markdown);
  const types = "application/vnd.openxmlformats-officedocument.wordprocessingml.";
  const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
  const packageRels = "http://schemas.openxmlformats.org/package/2006/relationships";
  zip.file(
    "[Content_Types].xml",
    `${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${types}document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${types}styles+xml"/><Override PartName="/word/numbering.xml" ContentType="${types}numbering+xml"/></Types>`,
  );
  zip.file(
    "_rels/.rels",
    `${xml}<Relationships xmlns="${packageRels}"><Relationship Id="rId1" Type="${office}officeDocument" Target="word/document.xml"/></Relationships>`,
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `${xml}<Relationships xmlns="${packageRels}"><Relationship Id="rId1" Type="${office}styles" Target="styles.xml"/><Relationship Id="rId2" Type="${office}numbering" Target="numbering.xml"/></Relationships>`,
  );
  zip.file("word/styles.xml", styles);
  zip.file("word/numbering.xml", numbering(content.starts));
  zip.file(
    "word/document.xml",
    `${xml}<w:document ${word}><w:body>${content.xml}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`,
  );
  return zip.generateAsync({ type: "base64", compression: "DEFLATE" });
}

/** The text of a Word file with tracked changes accepted. Pictures and comments stay in the file. */
export async function markdownFromWord(file: Uint8Array | string): Promise<string> {
  const { exportDocxMarkdown } = await import("@betteroffice/docx");
  const { markdown, truncated } = await exportDocxMarkdown(
    typeof file === "string" ? base64Bytes(file) : file,
    { revisionView: "accepted", stories: ["body", "footnotes", "endnotes"], maxBytes: 1024 * 1024 },
  );
  if (truncated) throw new Error("Word file too long");
  return markdown
    .replaceAll(/<!-- docx-[^>]*-->\n?/gu, "")
    .replaceAll(/^(#{1,6} )\*\*(.+)\*\*$/gmu, "$1$2")
    .replaceAll(/\\\[((?:\^|S\d)[^\]\\]*)\\\]/gu, "[$1]")
    .replaceAll("\\_", "_")
    .replaceAll(/\n{3,}/gu, "\n\n")
    .trim();
}
