import { pipe } from "effect/Function";
import { IMAGE_DIMENSIONS_HEADER_BYTES } from "@t3tools/shared/imageDimensions";
import { rtfDropDownChoices } from "@t3tools/shared/rtfFormField";
import { notebookOutputGroups } from "@t3tools/shared/notebookOutput";
import { terminalOutputPlainText } from "@t3tools/shared/terminalOutput";
import { decodeHTMLAttribute } from "entities";
import type JSZip from "jszip";

import { type OfficeWorkerResult, type NotebookCell } from "./officePreviewProtocol";
import { isPreviewError, PreviewError } from "./previewFailure";
import { officeXmlDecoder } from "./officeArchive";
import {
  archivePath,
  escape,
  find,
  imageFits,
  parseXml,
  repeat,
  scriptNumber,
  text,
  type XmlNode,
} from "./documentPreviewXml";

const TABLE_PREVIEW_MAX_ROWS = 500;
const TABLE_PREVIEW_MAX_COLUMNS = 50;

function base64ImageFits(base64: string) {
  return (
    /^[a-z\d+/]*={0,2}$/i.test(base64) &&
    base64.length % 4 !== 1 &&
    (!base64.endsWith("=") || base64.length % 4 === 0) &&
    imageFits(
      Uint8Array.from(
        atob(base64.slice(0, 4 * Math.ceil(IMAGE_DIMENSIONS_HEADER_BYTES / 3))),
        (char) => char.charCodeAt(0),
      ),
    )
  );
}
function htmlImagesFit(html: string) {
  // HTML attribute entities can obscure a data URL until the client parses it.
  for (const match of decodeHTMLAttribute(html).matchAll(
    /(?<=[\t\n\f\r "'/])src[\t\n\f\r ]*=[\t\n\f\r ]*(["'])[\t\n\f\r ]*data:image\/(?:png|jpe?g|gif|webp);base64,([a-z\d+/\t\n\f\r ]*(?:=[\t\n\f\r ]*){0,2})\1|data:image\/(?:png|jpe?g|gif|webp);base64,([a-z\d+/]*={0,2})/gi,
  ))
    if (!base64ImageFits(match[2]?.replaceAll(/[\t\n\f\r ]/g, "") ?? match[3]!)) return false;
  return true;
}
async function imageData(archive: JSZip, path: string | null): Promise<string> {
  if (!path) return "";
  const mime = (
    { png: "png", jpg: "jpeg", jpeg: "jpeg", gif: "gif", webp: "webp" } as Record<string, string>
  )[path.split(".").at(-1)?.toLowerCase() ?? ""];
  const entry = archive.file(path);
  if (!mime || !entry) return "";
  const bytes = await entry.async("uint8array");
  if (bytes.length > 4 * 1024 * 1024 || !imageFits(bytes)) return "";
  reserveMarkup(4 * Math.ceil(bytes.length / 3) + 100);
  return `data:image/${mime};base64,${await entry.async("base64")}`;
}
let markupBytes = 0;
const odfNotes: string[] = [];
let odfSlide = 0;
let odfPageName = "";
function reserveMarkup(size: number) {
  markupBytes += size;
  if (markupBytes > 16 * 1024 * 1024) throw new PreviewError({ code: "rendered-too-large" });
}
function boundedMarkup(value: string): string {
  reserveMarkup(value.length);
  return value;
}
function odfListStart(node: XmlNode | undefined): number | undefined {
  const start = node?.attrs["text:start-value"]?.trim();
  if (!start || !/^[+-]?\d+$/.test(start)) return undefined;
  const value = Number(start);
  return value >= 0 && value <= 2_147_483_647 ? value : undefined;
}
const odfMarkerlessItem = (item: XmlNode) =>
  item.name === "text:list-item" &&
  item.children.some((child) => child.name === "text:list") &&
  !item.children.some((child) => child.name === "text:p" || child.name === "text:h");
// Writer hides text whose character style sets text:display="none"; a style without it inherits from its
// parent style, and a span whose styles set nothing inherits from the enclosing span.
// ODF 1.3 Part 3 §19.510: parent-style-name names a common style, never an automatic one.
// Paragraph styles hide their paragraph's text the same way, within the paragraph family.
function odfStyleMarks(
  styles: Map<string, XmlNode>,
  family: "text" | "paragraph",
  name = "",
): { readonly script?: "sup" | "sub" | null } {
  let style = styles.get(`auto\n${family}\n${name}`) ?? styles.get(`common\n${family}\n${name}`);
  for (const seen = new Set<XmlNode>(); style && !seen.has(style);) {
    seen.add(style);
    const position = find(style, "style:text-properties")[0]?.attrs["style:text-position"]?.trim();
    if (position) {
      const first = position.split(/\s+/)[0]?.toLowerCase() ?? "";
      if (first === "super") return { script: "sup" };
      if (first === "sub") return { script: "sub" };
      const percent = Number.parseFloat(first);
      if (Number.isFinite(percent)) {
        return { script: percent > 0 ? "sup" : percent < 0 ? "sub" : null };
      }
      return { script: null };
    }
    style = styles.get(`common\n${family}\n${style.attrs["style:parent-style-name"] ?? ""}`);
  }
  return {};
}

function odfStyleHidden(
  styles: Map<string, XmlNode>,
  family: "text" | "paragraph",
  name = "",
): boolean | undefined {
  let style = styles.get(`auto\n${family}\n${name}`) ?? styles.get(`common\n${family}\n${name}`);
  for (const seen = new Set<XmlNode>(); style && !seen.has(style);) {
    seen.add(style);
    const display = find(style, "style:text-properties")[0]?.attrs["text:display"]?.trim();
    if (display) return display === "none";
    style = styles.get(`common\n${family}\n${style.attrs["style:parent-style-name"] ?? ""}`);
  }
  return undefined;
}
// Writer recomputes hidden-text and hidden-paragraph fields from text:condition on load and ignores
// the saved text:is-hidden, so only a literal condition can be decided here; others stay undecided.
function odfFieldHidden(field: XmlNode): boolean | undefined {
  const condition = (field.attrs["text:condition"] ?? "")
    .trim()
    .replace(/^ooow:/, "")
    .trim();
  if (!condition || /^false$/i.test(condition)) return false;
  if (/^true$/i.test(condition)) return true;
  return /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(condition) ? Number(condition) !== 0 : undefined;
}
async function odfHtml(
  node: XmlNode,
  archive: JSZip,
  listStyles: Map<string, XmlNode>,
  imageAlt = "",
  inRepeatedRow = false,
  list: [string, number] = ["", 0],
  orderedLevel?: XmlNode,
  listEnds = new Map<string, number>(),
  hidden = false,
): Promise<string> {
  // Impress saves slide fields as placeholders and shows an unnamed slide's "pageN" as "Slide N".
  const slideField = !odfSlide
    ? undefined
    : node.name === "text:page-number" && text(node) === "<number>"
      ? String(odfSlide)
      : (node.name === "loext:page-name" || node.name === "text:page-name") &&
          text(node) === "<slide-name>"
        ? odfPageName && odfPageName !== `page${odfSlide}`
          ? odfPageName
          : `Slide ${odfSlide}`
        : undefined;
  if (
    hidden &&
    (slideField !== undefined ||
      ["#text", "text:s", "text:tab", "text:line-break", "text:note", "draw:image"].includes(
        node.name,
      ))
  )
    return "";
  if (node.name === "#text" || slideField !== undefined)
    return pipe(slideField ?? text(node), escape, boundedMarkup);
  if (node.name === "text:s" || node.name === "text:tab") {
    const space =
      node.name === "text:tab" ? "&#9;" : " ".repeat(repeat(node.attrs["text:c"], 100, 0));
    return space && boundedMarkup(`<span data-odf-whitespace>${space}</span>`);
  }
  if (node.name === "text:line-break") return boundedMarkup("<br>");
  if (node.name === "text:hidden-text") {
    const value = node.attrs["text:string-value"];
    const fieldHidden = odfFieldHidden(node);
    if (fieldHidden) return "";
    if (fieldHidden === false && value !== undefined)
      return hidden ? "" : pipe(value, escape, boundedMarkup);
  }
  if (node.name === "text:p" || node.name === "text:h") {
    // A frame or note anchored here holds its own paragraphs, whose fields do not hide this one.
    const ownFields = (parent: XmlNode): XmlNode[] =>
      parent.children.flatMap((child) =>
        child.name === "text:hidden-paragraph"
          ? [child]
          : child.name === "text:p" || child.name === "text:h"
            ? []
            : ownFields(child),
      );
    const fields = ownFields(node);
    if (fields.length && fields.every((field) => odfFieldHidden(field))) return "";
  }
  if (node.name === "text:note") {
    const mark = `<sup>${escape(find(node, "text:note-citation", "text:note-body").map(text).join(""))}</sup>`;
    const [body] = find(node, "text:note-body");
    const html = body ? (await odfHtml(body, archive, listStyles)).trimStart() : "";
    odfNotes.push(
      html.startsWith("<p>")
        ? `<p>${boundedMarkup(mark)}${html.slice(3)}`
        : `${boundedMarkup(`<p>${mark}</p>`)}${html}`,
    );
    return boundedMarkup(mark);
  }
  if (node.name === "draw:image") {
    const src = await imageData(
      archive,
      archivePath("content.xml", node.attrs["xlink:href"] ?? ""),
    );
    return src ? `<img src="${src}" alt="${boundedMarkup(escape(imageAlt))}">` : "";
  }
  if (
    [
      "office:annotation",
      "presentation:notes",
      "svg:title",
      "svg:desc",
      "text:tracked-changes",
      "office:scripts",
      "draw:object",
      "draw:object-ole",
      "text:table-of-content-source",
      "text:illustration-index-source",
      "text:table-index-source",
      "text:object-index-source",
      "text:user-index-source",
      "text:alphabetical-index-source",
      "text:bibliography-source",
      "table:covered-table-cell",
    ].includes(node.name) ||
    (node.name === "text:section" && node.attrs["text:display"]?.trim() === "none") ||
    // LibreOffice marks objects hidden on screen "none", or "printer" when they still print.
    ["none", "printer"].includes(node.attrs["drawooo:display"]?.trim() ?? "")
  )
    return "";
  const childImageAlt =
    node.name === "draw:frame"
      ? ["svg:title", "svg:desc"]
          .map((name) => node.children.find((child) => child.name === name))
          .map((child) => (child ? text(child).trim() : ""))
          .filter(Boolean)
          .join(" ")
      : "";
  let children = "";
  const paragraph = node.name === "text:p" || node.name === "text:h";
  const childHidden =
    node.name === "text:span" || paragraph
      ? (odfStyleHidden(
          listStyles,
          paragraph ? "paragraph" : "text",
          node.attrs["text:style-name"],
        ) ?? hidden)
      : hidden;
  const repeatedRow =
    node.name === "table:table-row"
      ? Number(node.attrs["table:number-rows-repeated"]) > 1
      : inRepeatedRow;
  // Sub-lists nest directly in list items; a list in a table cell, frame or note restarts at level 1.
  const nextList: [string, number] =
    node.name === "text:list"
      ? [node.attrs["text:style-name"] || list[0], list[1] + 1]
      : node.name === "text:list-item" || node.name === "text:list-header"
        ? list
        : ["", 0];
  const numberStyle =
    node.name === "text:list"
      ? listStyles
          .get(nextList[0])
          ?.children.find(
            (level) =>
              level.name === "text:list-level-style-number" &&
              level.attrs["text:level"] === String(nextList[1]) &&
              level.attrs["style:num-format"] !== undefined,
          )
      : undefined;
  const numberingLevel = numberStyle?.attrs["style:num-format"] ? numberStyle : undefined;
  // Impress counts a shape's or table cell's numbered lists as one run, over plain paragraphs, until a bullet
  // list or another number format or start value breaks it.
  const odpRun = "\nodp";
  const endOdpRun = () =>
    listEnds.forEach((_, key) => key.startsWith(odpRun) && listEnds.delete(key));
  if (odfSlide && (node.name.startsWith("draw:") || node.name === "table:table-cell")) endOdpRun();
  for (const child of node.children)
    children += await odfHtml(
      child,
      archive,
      listStyles,
      childImageAlt,
      repeatedRow,
      nextList,
      numberingLevel,
      listEnds,
      childHidden,
    );
  if (paragraph && childHidden && !children) return "";
  if (odfMarkerlessItem(node)) return children;
  const tags: Record<string, string> = {
    "text:p": "p",
    "text:h": "h2",
    "text:span": "span",
    "text:list": numberingLevel ? "ol" : "ul",
    "text:list-item": "li",
    "table:table": "table",
    "table:table-row": "tr",
    "table:table-cell": "td",
    "text:ruby": "ruby",
    "text:ruby-text": "rt",
  };
  const level = node.name === "text:h" ? Number(node.attrs["text:outline-level"]) : NaN;
  const tag =
    Number.isSafeInteger(level) && level >= 1 ? `h${Math.min(level, 6)}` : tags[node.name];
  if (!tag || (tag === "span" && (childHidden || !children))) return children;
  const count =
    tag === "tr"
      ? repeat(node.attrs["table:number-rows-repeated"], TABLE_PREVIEW_MAX_ROWS)
      : tag === "td"
        ? repeat(node.attrs["table:number-columns-repeated"], TABLE_PREVIEW_MAX_COLUMNS)
        : 1;
  // A list split by a paragraph continues the one it names, or the last one in its style and level.
  const styleKey = `${nextList[0]}\n${nextList[1]}`;
  const odpList = odfSlide > 0 && node.name === "text:list" && nextList[1] === 1;
  const odpKey = `${odpRun}${["style:num-format", "style:num-prefix", "style:num-suffix"].map((name) => numberStyle?.attrs[name]).join("\n")}\n${odfListStart(numberStyle) ?? 1}`;
  const continueNumbering = node.attrs["text:continue-numbering"];
  const continueKey =
    node.attrs["text:continue-list"] ??
    (continueNumbering === "true"
      ? styleKey
      : odpList && continueNumbering === undefined
        ? odpKey
        : undefined);
  const continuedFrom = numberingLevel && continueKey ? listEnds.get(continueKey) : undefined;
  let start =
    continuedFrom === undefined
      ? odfListStart(tag === "li" && orderedLevel ? node : numberingLevel)
      : continuedFrom + 1;
  if (numberingLevel) {
    let seen = continuedFrom !== undefined;
    let last = (start ?? 1) - 1;
    for (const item of node.children) {
      if (item.name !== "text:list-item") continue;
      if (!odfMarkerlessItem(item)) last = odfListStart(item) ?? last + 1;
      else if (!seen) start = ++last + 1;
      seen = true;
    }
    listEnds.set(styleKey, last);
    if (odpList) {
      endOdpRun();
      listEnds.set(odpKey, last);
    }
    if (node.attrs["xml:id"]) listEnds.set(node.attrs["xml:id"], last);
  }
  if (odpList && !numberingLevel) endOdpRun();
  let attributes = start === undefined ? "" : ` ${tag === "ol" ? "start" : "value"}="${start}"`;
  if (numberStyle?.attrs["style:num-format"] === "") attributes += " data-odf-unmarked";
  const format = numberingLevel?.attrs["style:num-format"] ?? "";
  if (/^[aAiI]$/.test(format)) attributes += ` type="${format}"`;
  // Writer draws a level's own prefix and suffix around each number, as in "(i)" or "1)".
  const [prefix = "", suffix] = ["style:num-prefix", "style:num-suffix"].map(
    (name) => orderedLevel?.attrs[name],
  );
  if (tag === "li" && orderedLevel && (prefix || (suffix ?? ".") !== "."))
    attributes += ` data-odf-prefix="${escape(prefix)}" data-odf-suffix="${escape(suffix ?? "")}" data-odf-format="${escape(orderedLevel.attrs["style:num-format"] ?? "")}"`;
  // Spans on repeated cells or rows would multiply past the preview's table limits.
  if (tag === "td" && count === 1)
    for (const [name, attr, max] of [
      ["colspan", "table:number-columns-spanned", TABLE_PREVIEW_MAX_COLUMNS],
      ["rowspan", "table:number-rows-spanned", repeatedRow ? 1 : TABLE_PREVIEW_MAX_ROWS],
    ] as const) {
      const span = Number(node.attrs[attr]);
      if (max > 1 && Number.isSafeInteger(span) && span > 1)
        attributes += ` ${name}="${Math.min(span, max)}"`;
    }
  // Writer shows a paragraph with no text as a blank line, but hides one whose text is all hidden;
  // an empty <p> collapses into the margins around it.
  const blank = paragraph && !children && !text(node);
  const markup = `<${tag}${attributes}>${blank ? "<br>" : children}</${tag}>`;
  reserveMarkup(count * markup.length - children.length);
  return markup.repeat(count);
}
// A drawing can contain paragraphs of its own, even when anchored inside cell text.
function withoutOdsDrawings(node: XmlNode): XmlNode | undefined {
  if (node.name.startsWith("draw:")) return undefined;
  let children: XmlNode[] | undefined;
  for (const [index, child] of node.children.entries()) {
    const content = withoutOdsDrawings(child);
    if (content !== child) children ??= node.children.slice(0, index);
    if (content) children?.push(content);
  }
  return children ? { ...node, children } : node;
}
// Calc saves a raised or lowered run, such as the 2 of m², as a span with a text style.
// A nested span's own position, including baseline "0%", overrides its parent's.
function withOdsScriptNumbers(
  node: XmlNode,
  styles: Map<string, XmlNode>,
  script: "sup" | "sub" | null = null,
): XmlNode {
  if (node.name === "#text") {
    const value = script && scriptNumber(script, node.text);
    return value ? { ...node, text: value } : node;
  }
  const own =
    node.name === "text:span"
      ? odfStyleMarks(styles, "text", node.attrs["text:style-name"]).script
      : undefined;
  const childScript = own === undefined ? script : own;
  const children = node.children.map((child) => withOdsScriptNumbers(child, styles, childScript));
  return children.some((child, index) => child !== node.children[index])
    ? { ...node, children }
    : node;
}
function odsCellText(cell: XmlNode, styles: Map<string, XmlNode>): string {
  const paragraphs = cell.children
    .filter((child) => child.name !== "office:annotation")
    .map(withoutOdsDrawings)
    .map((child) => child && withOdsScriptNumbers(child, styles))
    .flatMap((child) => (!child ? [] : child.name === "text:p" ? [child] : find(child, "text:p")))
    .map(text);
  return paragraphs.some(Boolean) ? paragraphs.join("\n") : "";
}
function odsColumnRunEnd(node: XmlNode, start: number): number {
  const end = start + repeat(node.attrs["table:number-columns-repeated"], Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(end)) throw new PreviewError({ code: "repeated-content-invalid" });
  return end;
}
export async function openDocument(
  archive: JSZip,
  kind: "odt" | "ods" | "odp",
): Promise<OfficeWorkerResult> {
  markupBytes = 0;
  odfNotes.length = 0;
  const content = await archive.file("content.xml")?.async("uint8array");
  if (!content?.length) throw new PreviewError({ code: "odf-no-content" });
  const root = parseXml(officeXmlDecoder(content).decode(content));
  if (kind === "ods") {
    const tables = find(root, "table:table");
    if (!tables.length || tables.length > 100) throw new PreviewError({ code: "ods-sheet-count" });
    const hidden = new Set<string>();
    const textStyles = new Map<string, XmlNode>();
    for (const style of find(root, "style:style", "office:body")) {
      const name = style.attrs["style:name"];
      if (!name) continue;
      if (style.attrs["style:family"] === "text") textStyles.set(`auto\ntext\n${name}`, style);
      if (
        style.attrs["style:family"] === "table" &&
        find(style, "style:table-properties")[0]?.attrs["table:display"]?.trim() === "false"
      )
        hidden.add(name);
    }
    const visible = tables.filter((table) => !hidden.has(table.attrs["table:style-name"] ?? ""));
    if (!visible.length) throw new PreviewError({ code: "ods-sheet-count" });
    let cellBytes = 0;
    return {
      type: "ods",
      sheets: visible.map((table) => {
        const rows: string[][] = [];
        const rowIndexes: number[] = [];
        let truncated = false;
        const pendingEmptyRows: number[] = [];
        // Calc hides rows and columns whose table:visibility is collapse or filter. The preview drops
        // them and labels the rest with their real positions, so addresses still match Calc.
        const shown = (node: XmlNode) =>
          !["collapse", "filter"].includes(node.attrs["table:visibility"]?.trim() ?? "");
        const columnIndexes: number[] = [];
        const omittedColumns: { start: number; end: number }[] = [];
        const addVisibleColumns = (start: number, end: number) => {
          while (start < end && columnIndexes.length < TABLE_PREVIEW_MAX_COLUMNS)
            columnIndexes.push(start++);
          if (start < end) omittedColumns.push({ start, end });
        };
        // Skip hidden runs without expanding them into individual columns.
        let sourceColumn = 0;
        let hidesColumns = false;
        for (const column of find(table, "table:table-column")) {
          const end = odsColumnRunEnd(column, sourceColumn);
          if (shown(column)) addVisibleColumns(sourceColumn, end);
          else hidesColumns = true;
          sourceColumn = end;
        }
        addVisibleColumns(sourceColumn, Number.MAX_SAFE_INTEGER);
        let sourceRow = 0;
        let hidesRows = false;
        for (const row of find(table, "table:table-row")) {
          const firstRow = sourceRow;
          sourceRow += repeat(row.attrs["table:number-rows-repeated"], Number.MAX_SAFE_INTEGER);
          if (!shown(row)) {
            hidesRows = true;
            continue;
          }
          const cells: string[] = [];
          let column = 0;
          for (const cell of row.children.filter((child) =>
            ["table:table-cell", "table:covered-table-cell"].includes(child.name),
          )) {
            const value =
              cell.name === "table:covered-table-cell"
                ? ""
                : odsCellText(cell, textStyles) ||
                  cell.attrs["office:value"] ||
                  cell.attrs["office:date-value"] ||
                  cell.attrs["office:time-value"] ||
                  cell.attrs["office:boolean-value"] ||
                  cell.attrs["office:string-value"] ||
                  "";
            const end = odsColumnRunEnd(cell, column);
            if ((columnIndexes[cells.length] ?? Infinity) < end && value.length > 10_000)
              throw new PreviewError({ code: "ods-cell-too-large" });
            while ((columnIndexes[cells.length] ?? Infinity) < end) cells.push(value);
            if (value && !truncated) {
              // Find the first omitted range whose exclusive end is after this run starts.
              let lower = 0;
              let upper = omittedColumns.length;
              while (lower < upper) {
                const middle = Math.floor((lower + upper) / 2);
                if (omittedColumns[middle]!.end <= column) lower = middle + 1;
                else upper = middle;
              }
              truncated = (omittedColumns[lower]?.start ?? Infinity) < end;
            }
            column = end;
          }
          while (cells.at(-1) === "") cells.pop();
          const count = Math.min(sourceRow - firstRow, TABLE_PREVIEW_MAX_ROWS + 1);
          if (!cells.length) {
            for (let i = 0; i < count && pendingEmptyRows.length <= TABLE_PREVIEW_MAX_ROWS; i++)
              pendingEmptyRows.push(firstRow + i);
            continue;
          }
          for (const index of pendingEmptyRows) {
            if (rows.length >= TABLE_PREVIEW_MAX_ROWS) break;
            rows.push([]);
            rowIndexes.push(index);
          }
          pendingEmptyRows.length = 0;
          if (rows.length + count > TABLE_PREVIEW_MAX_ROWS) truncated = true;
          if (rows.length >= TABLE_PREVIEW_MAX_ROWS) break;
          for (let i = 0; i < count && rows.length < TABLE_PREVIEW_MAX_ROWS; i++) {
            cellBytes += cells.reduce((size, cell) => size + cell.length, 0);
            if (cellBytes > 8 * 1024 * 1024) throw new PreviewError({ code: "ods-too-much-text" });
            rows.push(cells);
            rowIndexes.push(firstRow + i);
          }
        }
        return {
          name: table.attrs["table:name"] || undefined,
          rows,
          rowCount: rows.length,
          columns: rows.length && rows.reduce((columns, row) => Math.max(columns, row.length), 1),
          truncated,
          rowIndexes: hidesRows ? rowIndexes : undefined,
          columnIndexes: hidesColumns ? columnIndexes : undefined,
        };
      }),
    };
  }
  const pages = kind === "odp" ? find(root, "draw:page") : find(root, "office:text");
  if (!pages.length || pages.length > 500) throw new PreviewError({ code: "odf-page-count" });
  const listStyles = new Map<string, XmlNode>();
  if (find(root, "text:list").length || kind === "odt") {
    // Named styles live in styles.xml; it only decides numbering and hidden text, so a bad part loses both.
    let named: XmlNode[] = [];
    const styles = await archive.file("styles.xml")?.async("uint8array");
    try {
      if (styles?.length)
        named = find(parseXml(officeXmlDecoder(styles).decode(styles)), "office:styles");
    } catch (cause) {
      if (!isPreviewError(cause) && !(cause instanceof RangeError)) throw cause;
    }
    for (const style of [...named, root].flatMap((part) =>
      find(part, "text:list-style", "office:body"),
    ))
      if (style.attrs["style:name"]) listStyles.set(style.attrs["style:name"], style);
    if (kind === "odt")
      for (const [prefix, part] of [
        ...named.map((part) => ["common", part] as const),
        ["auto", root] as const,
      ])
        for (const style of find(part, "style:style", "office:body")) {
          const family = style.attrs["style:family"];
          if ((family === "text" || family === "paragraph") && style.attrs["style:name"])
            listStyles.set(`${prefix}\n${family}\n${style.attrs["style:name"]}`, style);
        }
  }
  const rendered = [];
  for (const page of pages) {
    odfSlide = kind === "odp" ? rendered.length + 1 : 0;
    odfPageName = page.attrs["draw:name"]?.trim() ?? "";
    const html = await odfHtml(page, archive, listStyles);
    rendered.push({
      title: page.attrs["draw:name"] || undefined,
      html: odfNotes.length
        ? `${html}${boundedMarkup("<hr>")}${odfNotes.splice(0).join("")}`
        : html,
    });
  }
  return { type: "document", navigation: kind === "odp" ? "slide" : "page", pages: rendered };
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function notebookText(value: unknown, limit = 256_000): string {
  const result =
    typeof value === "string"
      ? value
      : Array.isArray(value)
        ? value.filter((part) => typeof part === "string").join("")
        : "";
  if (result.length > limit) throw new PreviewError({ code: "notebook-cell-too-large" });
  return result;
}
// IPython traceback frames carry ANSI SGR colors and may omit a final newline.
function tracebackLines(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const frames = value
    .filter((frame): frame is string => typeof frame === "string")
    .map(terminalOutputPlainText);
  return frames.map((frame, index) =>
    index && !frames[index - 1]!.endsWith("\n") ? `\n${frame}` : frame,
  );
}
export function openNotebook(bytes: ArrayBuffer): OfficeWorkerResult {
  if (bytes.byteLength > 8 * 1024 * 1024) throw new PreviewError({ code: "notebook-too-large" });
  const notebook = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  if (notebook.nbformat !== 4 || !Array.isArray(notebook.cells) || notebook.cells.length > 500)
    throw new PreviewError({ code: "notebook-unsupported" });
  const metadata = record(notebook.metadata);
  const kernelspec = record(metadata.kernelspec);
  const explicitLanguage = [record(metadata.language_info).name, kernelspec.language].find(
    (value): value is string => typeof value === "string" && value !== "",
  );
  const language =
    (
      explicitLanguage ??
      (typeof kernelspec.name === "string" && kernelspec.name.toLowerCase() === "python3"
        ? "python"
        : "")
    )
      .replaceAll(/[^a-z\d+#-]/gi, "")
      .slice(0, 40) || "text";
  const cells: NotebookCell[] = notebook.cells.map((value) => {
    const cell = record(value);
    // Count outputs as shown: consecutive stream records of one name join into one block.
    const groups = Array.from(
      notebookOutputGroups(Array.isArray(cell.outputs) ? cell.outputs : [], notebookText),
    );
    if (groups.length > 100) throw new PreviewError({ code: "notebook-too-many-outputs" });
    return {
      kind: cell.cell_type === "markdown" ? "markdown" : cell.cell_type === "code" ? "code" : "raw",
      source: notebookText(cell.source),
      outputs: Array.from(groups, (group) => {
        if (group.kind === "stream") {
          return {
            kind: "text" as const,
            text: terminalOutputPlainText(group.text),
          };
        }
        const output = record(group.output);
        const data = record(output.data);
        for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
          if (data[mime]) {
            const base64 = notebookText(data[mime], 4 * 1024 * 1024).replaceAll(/\s/g, "");
            if (base64ImageFits(base64))
              return { kind: "image" as const, text: `data:${mime};base64,${base64}` };
          }
        }
        const html = notebookText(data["text/html"]);
        if (html.trim() && htmlImagesFit(html)) return { kind: "html" as const, text: html };
        const raw = notebookText(
          output.text ??
            data["text/plain"] ??
            data["text/markdown"] ??
            tracebackLines(output.traceback),
        );
        const text = terminalOutputPlainText(raw);
        if (text.trim() || output.output_type !== "error") return { kind: "text" as const, text };
        const summary = [output.ename, output.evalue]
          .filter((part) => typeof part === "string")
          .map((part) => terminalOutputPlainText(notebookText(part)))
          .filter((part) => part.trim().length > 0)
          .join(": ");
        return { kind: "text" as const, text: summary };
      }).filter((output) => output.text.trim().length > 0),
    };
  });
  return { type: "notebook", language, cells };
}

// Characters RTF writes as control symbols (`\~`) and control words (`\emspace`).
const RTF_CHARACTERS = new Map([
  ["~", "\u00a0"],
  ["_", "\u2011"],
  ["-", "\u00ad"],
  ["tab", "\t"],
  ["endash", "–"],
  // oxlint-disable-next-line t3code/no-em-dash-copy -- Preserve the RTF document's punctuation.
  ["emdash", "—"],
  ["bullet", "•"],
  ["lquote", "‘"],
  ["rquote", "’"],
  ["ldblquote", "“"],
  ["rdblquote", "”"],
  ["enspace", "\u2002"],
  ["emspace", "\u2003"],
  ["qmspace", "\u2005"],
  ["zwbo", "\u200b"],
  ["zwnj", "\u200c"],
  ["zwj", "\u200d"],
  ["ltrmark", "\u200e"],
  ["rtlmark", "\u200f"],
]);

// LibreOffice writes Word's Symbol and Wingdings list bullets as private-use characters, which no
// system font draws. It does not always name the font in the marker, so the marker decides.
const RTF_LIST_BULLETS = new Map([
  [0xf0b7, "\u2022"],
  [0xf0a7, "\u25aa"],
]);

// It writes other characters in the Symbol font as U+F020 to U+F0FF too, with the font named but
// not always marked \fcharset2. The printable Adobe Symbol encoding, 16 to a row, matching the
// server's Word mapping; blank entries are glyph pieces.
// https://www.unicode.org/Public/MAPPINGS/VENDORS/ADOBE/symbol.txt
const RTF_SYMBOL_ROWS = [
  " !∀#∃%&∋()∗+,−./",
  "0123456789:;<=>?",
  "≅ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟ",
  "ΠΘΡΣΤΥςΩΞΨΖ[∴]⊥_",
  " αβχδεφγηιϕκλμνο",
  "πθρστυϖωξψζ{|}∼",
  "",
  "",
  "€ϒ′≤⁄∞ƒ♣♦♥♠↔←↑→↓",
  "°±″≥×∝∂•÷≠≡≈…  ↵",
  "ℵℑℜ℘⊗⊕∅∩∪⊃⊇⊄⊂⊆∈∉",
  "∠∇®©™∏√⋅¬∧∨⇔⇐⇑⇒⇓",
  "◊〈®©™∑",
  " 〉∫⌠ ⌡",
];

const RTF_UNDERLINE_WORD =
  /^(?:ul|uld|uldash|uldashd|uldashdd|uldb|ulhair|ulhwave|ulldash|ulth|ulthd|ulthdash|ulthdashd|ulthdashdd|ulthldash|ululdbwave|ulw|ulwave)$/;

const rtfCodePageLabel = (codePage: number) =>
  (
    {
      0: "windows-1252",
      866: "ibm866",
      65001: "utf-8",
      932: "shift_jis",
      936: "gbk",
      949: "euc-kr",
      950: "big5",
      874: "windows-874",
      10000: "macintosh",
      20866: "koi8-r",
      21866: "koi8-u",
      28591: "iso-8859-1",
      28592: "iso-8859-2",
      28593: "iso-8859-3",
      28594: "iso-8859-4",
      28595: "iso-8859-5",
      28596: "iso-8859-6",
      28597: "iso-8859-7",
      28598: "iso-8859-8",
      28599: "iso-8859-9",
      28603: "iso-8859-13",
      28605: "iso-8859-15",
      54936: "gb18030",
    } as Record<number, string>
  )[codePage] ?? `windows-${codePage}`;

type RtfDecoder = { readonly encoding: string; decode(input: Uint8Array): string };

// TextDecoder has no IBM437 or IBM850 label. Bytes below 0x80 are ASCII in both;
// the upper halves come from unicode.org/Public/MAPPINGS/VENDORS/MICSFT/PC/.
const dosRtfDecoder = (encoding: string, high: string): RtfDecoder => ({
  encoding,
  decode: (input) => {
    let text = "";
    for (const byte of input)
      text += byte < 0x80 ? String.fromCharCode(byte) : high.charAt(byte - 0x80);
    return text;
  },
});
const RTF_DOS_DECODERS: Record<number, RtfDecoder> = {
  437: dosRtfDecoder(
    "ibm437",
    "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
      "└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0",
  ),
  850: dosRtfDecoder(
    "ibm850",
    "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐" +
      "└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0",
  ),
};
const rtfCodePageDecoder = (codePage: number): RtfDecoder =>
  RTF_DOS_DECODERS[codePage] ?? new TextDecoder(rtfCodePageLabel(codePage), { ignoreBOM: true });

export function openRtf(bytes: ArrayBuffer): OfficeWorkerResult {
  if (bytes.byteLength > 8 * 1024 * 1024) throw new PreviewError({ code: "rtf-too-large" });
  // Keep byte offsets intact for binary destinations and multibyte code pages.
  const input = new Uint8Array(bytes);
  let source = "";
  for (let offset = 0; offset < input.length; offset += 8192)
    source += String.fromCharCode(...input.subarray(offset, offset + 8192));
  if (!source.startsWith("{\\rtf")) throw new PreviewError({ code: "rtf-invalid" });
  let state = {
    skip: false,
    nestedTableProperties: false,
    deleted: false,
    hiddenText: false,
    inTable: false,
    // A text box in a cell stays in that cell after its own \pard.
    storyInTable: false,
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    script: null as "sup" | "sub" | null,
    uc: 1,
    font: 0,
    fontTable: false,
    fontFile: false,
    listText: false,
    decoder: new TextDecoder("windows-1252") as RtfDecoder,
  };
  // A font's \cpg, else its \fcharset, encodes the bytes written in that font. A \cpg inside
  // \fontfile encodes the font's file name instead.
  const fontCharsets = new Map<number, RtfDecoder>();
  const fontCodePages = new Map<number, RtfDecoder>();
  // Word writes its Symbol and Wingdings list bullets as bytes in a symbol font (\fcharset2).
  const symbolFonts = new Set<number>();
  const symbolNamedFonts = new Set<number>();
  // A font entry's own text up to its ";", not its nested {\*\panose} or {\*\falt} groups.
  let fontName: { depth: number; text: string } | undefined;
  const symbolCharacter = (code: number) => {
    if (code < 0xf020 || code > 0xf0ff || !symbolNamedFonts.has(state.font)) return;
    const glyph = RTF_SYMBOL_ROWS[(code >> 4) - 0xf02]?.[code & 15];
    return glyph === " " && code !== 0xf020 ? undefined : glyph;
  };
  let defaultFont = 0;
  const stack: (typeof state)[] = [];
  let html = "";
  const pages: { title: undefined; html: string }[] = [];
  let completedLength = 0;
  // Footnotes follow the page text, as in ODT previews; noteDepth marks the open footnote group.
  let notes = "";
  let noteCount = 0;
  let noteDepth: number | undefined;
  let noteParent = "";
  const finishPage = () => {
    if (pages.length >= 500) throw new PreviewError({ code: "rtf-too-many-pages" });
    pages.push({
      title: undefined,
      html: `<p data-rtf-whitespace>${html}</p>${notes && `<hr>${notes}`}`,
    });
    completedLength += html.length;
    html = notes = "";
    nestedRowEnd = -1;
  };
  let nestedRowEnd = -1;
  let run = "";
  let fallback = 0;
  const hidden = (group = state) => group.skip || group.deleted || group.hiddenText;
  // A table cell's lines share its column, so the row stays on one line.
  const lineBreak = () => (state.inTable ? " " : "<br>");
  const encoded = new Uint8Array(bytes.byteLength);
  let encodedLength = 0;
  const decodeBytes = () => {
    if (!encodedLength) return;
    run += escape(
      (fontCodePages.get(state.font) ?? fontCharsets.get(state.font) ?? state.decoder).decode(
        encoded.subarray(0, encodedLength),
      ),
    );
    encodedLength = 0;
  };
  const flush = () => {
    decodeBytes();
    if (completedLength + html.length + run.length > 8 * 1024 * 1024)
      throw new PreviewError({ code: "rtf-too-much-content" });
    if (!run) return;
    let span = run;
    if (state.bold) span = `<strong>${span}</strong>`;
    if (state.italic) span = `<em>${span}</em>`;
    if (state.underline) span = `<u>${span}</u>`;
    if (state.strike) span = `<s>${span}</s>`;
    if (state.script) span = `<${state.script}>${span}</${state.script}>`;
    html += span;
    run = "";
  };
  const emit = (value: string, skip = hidden()) => {
    if (fallback > 0) {
      fallback--;
      return;
    }
    if (skip) return;
    decodeBytes();
    run += escape(value);
    if (completedLength + html.length + run.length > 8 * 1024 * 1024)
      throw new PreviewError({ code: "rtf-too-much-content" });
  };
  const emitByte = (value: number) => {
    if (state.fontTable && fontName?.depth === stack.length) {
      if (value !== 0x3b) fontName.text += String.fromCharCode(value);
      else {
        if (fontName.text.trim().toLowerCase() === "symbol") symbolNamedFonts.add(state.font);
        fontName = undefined;
      }
    }
    const bullet =
      state.listText && symbolFonts.has(state.font) && RTF_LIST_BULLETS.get(0xf000 + value);
    if (bullet) emit(bullet);
    else if (fallback > 0) fallback--;
    else if (!hidden()) encoded[encodedLength++] = value;
  };
  const nestedTablePropertiesHeader = /[\r\n]*\\\*[\r\n]*\\nesttableprops(?![A-Za-z])/y;
  // A MACROBUTTON field's text follows this header; (?![ \r\n]) keeps a failed match linear.
  const macroButtonHeader =
    /^ *MACROBUTTON +[^\s\\{}]+ [ \r\n]*(?![ \r\n])(?=(?:[^\\{}]|\\[^])*\}\})/;
  const dropDownChoice = rtfDropDownChoices(source);
  let shownEntry: number | undefined;
  for (let i = 0; i < source.length;) {
    const char = source[i++];
    if (char === "{") {
      flush();
      fallback = 0;
      if (stack.length > 100) throw new PreviewError({ code: "rtf-too-deep" });
      stack.push({ ...state });
      // Only this destination's own row marker can render while its contents are skipped.
      nestedTablePropertiesHeader.lastIndex = i;
      state.nestedTableProperties = !state.skip && nestedTablePropertiesHeader.test(source);
    } else if (char === "}") {
      flush();
      fallback = 0;
      if (noteDepth === stack.length) {
        notes += `<p data-rtf-whitespace>${html}</p>`;
        completedLength += html.length;
        html = noteParent;
        noteDepth = undefined;
      }
      const parent = stack.pop();
      if (!parent) throw new PreviewError({ code: "rtf-damaged" });
      state = parent;
    } else if (char === "\\") {
      const next = source[i];
      if (next === "'") {
        const hex = source.slice(i + 1, i + 3);
        if (!/^[\da-f]{2}$/i.test(hex)) throw new PreviewError({ code: "rtf-byte-escape" });
        i += 3;
        emitByte(Number.parseInt(hex, 16));
        continue;
      }
      // \u, \uc and skipped fallbacks change no formatting, so a character written as two \u
      // words stays in one run.
      if (fallback === 0 && !/^uc?-?\d/.test(source.slice(i, i + 4))) flush();
      if (next === "\\" || next === "{" || next === "}") {
        i++;
        emit(next);
        continue;
      }
      if (next === "*") {
        // Shape instructions are an optional destination, but a text box keeps its text there.
        if (!/^\*[\r\n]*\\(?:shpinst|footnote)(?![a-z])/i.test(source.slice(i, i + 16)))
          state.skip = true;
        i++;
        continue;
      }
      const match = /^([a-z]+)(-?\d+)? ?/i.exec(source.slice(i));
      if (!match) {
        const character = RTF_CHARACTERS.get(next!);
        if (character) emit(character);
        // A backslash before a line break is \par; TextEdit ends paragraphs this way.
        else if (next === "\n" || next === "\r") {
          if (fallback > 0) fallback--;
          else if (!hidden()) html += lineBreak();
        }
        i++;
        continue;
      }
      i += match[0].length;
      const word = match[1];
      const arg = match[2] === undefined ? 1 : Number(match[2]);
      if (word === "bin") {
        if (!Number.isSafeInteger(arg) || arg < 0 || arg > source.length - i)
          throw new PreviewError({ code: "rtf-binary-data" });
        i += arg;
      }
      if (fallback > 0) {
        fallback--;
        continue;
      }
      if (word === "fonttbl") {
        state.fontTable = true;
        state.skip = true;
      } else if (word === "deff") state.font = defaultFont = arg;
      else if (word === "f") {
        state.font = arg;
        if (state.fontTable) {
          fontCharsets.delete(arg);
          fontCodePages.delete(arg);
          symbolFonts.delete(arg);
          symbolNamedFonts.delete(arg);
          fontName = { depth: stack.length, text: "" };
        }
      } else if (word === "fcharset" && state.fontTable) {
        const label = (
          {
            0: "windows-1252",
            77: "macintosh",
            128: "shift_jis",
            129: "euc-kr",
            134: "gbk",
            136: "big5",
            161: "windows-1253",
            162: "windows-1254",
            163: "windows-1258",
            177: "windows-1255",
            178: "windows-1256",
            186: "windows-1257",
            204: "windows-1251",
            222: "windows-874",
            238: "windows-1250",
            255: "ibm866",
          } as Record<number, string>
        )[arg];
        if (label) fontCharsets.set(state.font, new TextDecoder(label));
        else if (arg === 1) fontCharsets.delete(state.font);
        else if (arg === 2) symbolFonts.add(state.font);
      } else if (word === "fontfile") state.fontFile = true;
      else if (word === "cpg" && state.fontTable && !state.fontFile) {
        try {
          fontCodePages.set(state.font, rtfCodePageDecoder(arg));
        } catch {
          // An unknown font code page leaves the font on its \fcharset.
        }
      } else if (word === "fldinst") {
        state.skip = true;
        // LibreOffice saves a placeholder as a MACROBUTTON field with no result; Word and LibreOffice show its text.
        const button = macroButtonHeader.exec(source.slice(i, i + 4096));
        const field = stack.at(-1);
        if (button && field && !hidden(field)) {
          decodeBytes();
          state.skip = false;
          i += button[0].length;
        } else if (field && !hidden(field)) shownEntry = dropDownChoice(i);
      } else if (word === "ffl" && i === shownEntry) {
        // A drop-down form field with no cached result shows the entry its instruction picks.
        decodeBytes();
        state.skip = false;
      } else if (
        [
          "colortbl",
          "stylesheet",
          "info",
          "pict",
          "object",
          // Shape properties, and the drawing that repeats a shape for older readers.
          "sp",
          "shprslt",
          "nonesttables",
          "header",
          "headerl",
          "headerr",
          "headerf",
          "footer",
          "footerl",
          "footerr",
          "footerf",
          "filetbl",
          "datastore",
          "themedata",
        ].includes(word!)
      )
        state.skip = true;
      else if (word === "mac") state.decoder = new TextDecoder("macintosh");
      else if (word === "pc") state.decoder = RTF_DOS_DECODERS[437]!;
      else if (word === "pca") state.decoder = RTF_DOS_DECODERS[850]!;
      else if (word === "ansicpg") {
        try {
          state.decoder = rtfCodePageDecoder(arg);
        } catch {
          throw new PreviewError({ code: "rtf-code-page" });
        }
      } else if (word === "b") state.bold = arg !== 0;
      else if (word === "i") state.italic = arg !== 0;
      else if (RTF_UNDERLINE_WORD.test(word!)) state.underline = arg !== 0;
      else if (word === "ulnone") state.underline = false;
      else if (word === "strike" || word === "striked") state.strike = arg !== 0;
      else if (word === "super") state.script = "sup";
      else if (word === "sub") state.script = "sub";
      else if (word === "nosupersub") state.script = null;
      else if (word === "deleted") state.deleted = arg !== 0;
      else if (word === "v") state.hiddenText = arg !== 0;
      // \intbl is a paragraph property, so it lasts until \pard resets the paragraph.
      else if (word === "intbl" || word === "pard")
        state.inTable = word === "intbl" || state.storyInTable;
      else if (word === "shptxt") state.storyInTable = state.inTable;
      else if (word === "plain")
        state = {
          ...state,
          deleted: false,
          hiddenText: false,
          bold: false,
          italic: false,
          underline: false,
          strike: false,
          script: null,
          font: defaultFont,
        };
      else if (word === "uc") state.uc = Math.max(0, Math.min(10, arg));
      // WordPad and older Word versions write list markers as \pntext.
      else if (word === "listtext" || word === "pntext") state.listText = true;
      else if (word === "u") {
        fallback = 0;
        const code = arg < 0 ? arg + 65536 : arg;
        // Chromium does not break lines at Unicode line and paragraph separators.
        if (code !== 0x2028 && code !== 0x2029)
          emit(
            (state.listText && RTF_LIST_BULLETS.get(code)) ||
              symbolCharacter(code) ||
              String.fromCharCode(code),
          );
        else if (!hidden()) {
          flush();
          html += lineBreak();
        }
        fallback = state.uc;
      } else if (!hidden() && word === "pagebb") {
        if (html) finishPage();
      } else if (word === "footnote") {
        if (hidden() || noteDepth !== undefined) state.skip = true;
        else {
          [noteDepth, noteParent, html] = [stack.length, html, ""];
          state.storyInTable = false;
        }
      } else if (word === "chftn" && !hidden())
        html += `<sup>${noteDepth === undefined ? ++noteCount : noteCount}</sup>`;
      else if (!hidden() && word === "page") finishPage();
      else if (word === "cell" || word === "nestcell") emit("\t", state.skip);
      else if (word === "nestrow" && (!state.skip || state.nestedTableProperties)) {
        html += "<br>";
        nestedRowEnd = html.length;
      } else if (!state.skip && word === "row") {
        // A cell holding only a nested table ends after the nested row's break; skip its empty line.
        if (nestedRowEnd >= 0 && /^\t*$/.test(html.slice(nestedRowEnd)))
          html = html.slice(0, nestedRowEnd);
        else html += "<br>";
        nestedRowEnd = -1;
      } else if (!hidden() && (word === "par" || word === "line")) html += lineBreak();
      // Writers usually end the paragraph before these breaks; a second break would add a blank line.
      else if (!hidden() && (word === "sect" || word === "column")) {
        if (html && !html.endsWith("<br>")) html += "<br>";
      } else {
        const character = RTF_CHARACTERS.get(word!);
        if (character) emit(character);
      }
    } else if (char !== "\r" && char !== "\n" && char) emitByte(char.charCodeAt(0));
  }
  if (stack.length) throw new PreviewError({ code: "rtf-damaged" });
  flush();
  if (html || !pages.length) finishPage();
  return { type: "document", navigation: "page", pages };
}
