import { scriptNumber } from "@t3tools/shared/scriptNumber";
import * as Function from "effect/Function";
import { IMAGE_DIMENSIONS_HEADER_BYTES } from "@t3tools/shared/imageDimensions";
import {
  RTF_CHARACTERS,
  RTF_LIST_BULLETS,
  RTF_TAB,
  rtfCodePageDecoder,
  rtfFontDecoder,
  rtfStyleFlag,
  closeRtfParagraph,
  isRtfTableParagraph,
  rtfSymbolField,
  symbolGlyph,
  symbolText,
  type RtfCharacterStyle,
  type RtfDecoder,
  type RtfParagraph,
} from "@t3tools/shared/rtf";
import { rtfFormFieldChoices } from "@t3tools/shared/rtfFormField";
import { notebookOutputGroups } from "@t3tools/shared/notebookOutput";
import { terminalOutputPlainText } from "@t3tools/shared/terminalOutput";
import { decodeHTMLAttribute } from "entities";
import type JSZip from "jszip";

import { base64Bytes } from "../../lib/base64";
import { type OfficeWorkerResult, type NotebookCell } from "./officePreviewProtocol";
import { isPreviewError, PreviewError } from "./previewFailure";
import { officeXmlDecoder } from "./officeArchive";
import {
  joinNotebookText,
  notebookAttachedImages,
  notebookImage,
  notebookJsonText,
  notebookRecord as record,
} from "@t3tools/client-runtime/notebook-images";
import { isSignedNumberDisplay } from "@t3tools/client-runtime/signed-number";
import {
  archivePath,
  escape,
  find,
  imageFits,
  parseXml,
  repeat,
  text,
  type XmlNode,
} from "./documentPreviewXml";

const TABLE_PREVIEW_MAX_ROWS = 500;
const TABLE_PREVIEW_MAX_COLUMNS = 50;

function base64ImageFits(base64: string) {
  if (
    !/^[a-z\d+/]*={0,2}$/i.test(base64) ||
    base64.length % 4 === 1 ||
    (base64.endsWith("=") && base64.length % 4 !== 0)
  )
    return false;
  const prefix = base64.slice(0, 4 * Math.ceil(IMAGE_DIMENSIONS_HEADER_BYTES / 3));
  const header = base64Bytes(prefix);
  if (imageFits(header)) return true;
  // A JPEG frame header can follow any amount of metadata, past the prefix.
  return (
    prefix.length < base64.length &&
    header[0] === 0xff &&
    header[1] === 0xd8 &&
    imageFits(base64Bytes(base64))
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
// Impress marks a layer hidden on screen once in styles.xml; its objects only name the layer.
let odfHiddenLayers = new Set<string>();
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
// Writer saves bold, italic, underline and strikethrough as character or paragraph style properties, like RTF's \b, \i, \ul and \strike.
// Impress keeps a shape's text formatting in its drawing (graphic) style, such as the bold Shapes style,
// and a placeholder's in its presentation style, whose bullet list has text properties of its own.
function odfStyleMarks(
  styles: Map<string, XmlNode>,
  family: "text" | "paragraph" | "graphic" | "presentation",
  name = "",
) {
  const found: Partial<Record<string, string>> = {};
  let style = styles.get(`auto\n${family}\n${name}`) ?? styles.get(`common\n${family}\n${name}`);
  for (const seen = new Set<XmlNode>(); style && !seen.has(style);) {
    seen.add(style);
    const properties = find(style, "style:text-properties", "text:list-style")[0]?.attrs ?? {};
    for (const key of [
      "fo:font-weight",
      "fo:font-style",
      "style:text-underline-style",
      "style:text-line-through-style",
      "style:text-position",
      "fo:text-transform",
      "fo:font-variant",
    ])
      found[key] ??= properties[key]?.trim();
    // Word turns a line off with its type alone, leaving out its style.
    for (const line of ["style:text-underline", "style:text-line-through"])
      found[`${line}-style`] ??= properties[`${line}-type`]?.trim();
    // style:font-name names a style:font-face declaration, which Writer may call "Symbol1".
    const face = properties["style:font-name"];
    found.font ??= (
      face === undefined
        ? properties["fo:font-family"]
        : (styles.get(`font\n${face}`)?.attrs["svg:font-family"] ?? face)
    )?.trim();
    style = styles.get(`common\n${family}\n${style.attrs["style:parent-style-name"] ?? ""}`);
  }
  // Writer saves raised and lowered text as "super", "sub" or a signed percentage; "0%" is baseline.
  const position = found["style:text-position"];
  const raised = position?.startsWith("super")
    ? 1
    : position?.startsWith("sub")
      ? -1
      : Math.sign(parseFloat(position ?? "") || 0);
  const script: "sup" | "sub" | null | undefined =
    position === undefined ? undefined : raised > 0 ? "sup" : raised < 0 ? "sub" : null;
  const on = (key: string) => !!found[key] && found[key] !== "none" && found[key] !== "normal";
  const marks = [
    ...(/^(?:bold|[6-9]00)$/.test(found["fo:font-weight"] ?? "") ? ["strong"] : []),
    ...(on("fo:font-style") ? ["em"] : []),
    ...(on("style:text-underline-style") ? ["u"] : []),
    ...(on("style:text-line-through-style") ? ["s"] : []),
  ];
  return {
    marks,
    script,
    normalWeight: /^(?:normal|400)$/.test(found["fo:font-weight"] ?? ""),
    normalStyle: found["fo:font-style"] === "normal",
    // Writer keeps characters it shows in the Symbol font as U+F020 to U+F0FF, as in RTF.
    symbol: found.font === undefined ? undefined : /^(['"]?)symbol\1$/i.test(found.font),
    caps:
      found["fo:text-transform"] === undefined
        ? undefined
        : found["fo:text-transform"] === "uppercase",
    smallCaps:
      found["fo:font-variant"] === undefined
        ? undefined
        : found["fo:font-variant"] === "small-caps",
    off: (["u", "s"] as const).filter(
      (mark) =>
        found[mark === "u" ? "style:text-underline-style" : "style:text-line-through-style"] ===
        "none",
    ),
  };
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
// The style and last number of each lower level of a list, by level.
type OdfSubEnds = { style: string; last: number | undefined }[];
async function odfHtml(
  node: XmlNode,
  archive: JSZip,
  listStyles: Map<string, XmlNode>,
  imageAlt = "",
  inRepeatedRow = false,
  list: [
    style: string,
    level: number,
    subEnds?: OdfSubEnds | undefined,
    carriedEnds?: OdfSubEnds | undefined,
  ] = ["", 0],
  orderedLevel?: XmlNode,
  listEnds = new Map<string, number>(),
  hidden = false,
  // Wraps text rather than the span, so an explicit baseline inside raised text can reset it.
  script: "sup" | "sub" | null = null,
  // CSS draws underline and strikethrough through every descendant, so they wrap text, letting a span turn them off.
  decorations: readonly ("u" | "s")[] = [],
  symbol = false,
  caps = false,
  subLists = new Map<string, OdfSubEnds>(),
  boxLists = new Map<string, OdfSubEnds>(),
  smallCaps = false,
): Promise<string> {
  // Symbol characters have no case in Writer, but the Greek letters they are mapped to do.
  const caseMark = symbol ? "" : caps ? "data-odf-caps" : smallCaps ? "data-odf-small-caps" : "";
  const decorate = (value: string) =>
    decorations.reduceRight(
      (inner, mark) => `<${mark}>${inner}</${mark}>`,
      caseMark ? `<span ${caseMark}>${value}</span>` : value,
    );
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
    return Function.pipe(
      slideField ?? (symbol ? symbolText(text(node)) : text(node)),
      escape,
      (value) => (value ? decorate(value) : value),
      (value) => (script && value ? `<${script}>${value}</${script}>` : value),
      boundedMarkup,
    );
  if (node.name === "text:s" || node.name === "text:tab") {
    const space =
      node.name === "text:tab" ? "&#9;" : " ".repeat(repeat(node.attrs["text:c"], 100, 0));
    return space && boundedMarkup(decorate(`<span data-odf-whitespace>${space}</span>`));
  }
  if (node.name === "text:line-break") return boundedMarkup("<br>");
  if (node.name === "text:hidden-text") {
    const value = node.attrs["text:string-value"];
    const fieldHidden = odfFieldHidden(node);
    if (fieldHidden) return "";
    if (fieldHidden === false && value !== undefined)
      return hidden ? "" : Function.pipe(value, escape, decorate, boundedMarkup);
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
    const open = /^<p(?:\s[^>]*)?>/.exec(html);
    odfNotes.push(
      open
        ? `${open[0]}${boundedMarkup(mark)}${html.slice(open[0].length)}`
        : `${boundedMarkup(`<p>${mark}</p>`)}${html}`,
    );
    return boundedMarkup(decorate(mark));
  }
  if (node.name === "draw:image") {
    const src = await imageData(
      archive,
      archivePath("content.xml", node.attrs["xlink:href"] ?? ""),
    );
    const image = src ? `<img src="${src}" alt="${boundedMarkup(escape(imageAlt))}">` : "";
    // Impress saves words typed on a picture as paragraphs or lists inside it; most hold one empty paragraph.
    const words = node.children.filter((child) => child.name.startsWith("text:"));
    if (!words.some((child) => text(child).trim())) return image;
    const box = { ...node, name: "draw:text-box", children: words };
    return `${image}${await odfHtml(box, archive, listStyles, "", false, list, undefined, listEnds, hidden, script, decorations, symbol, caps, subLists, boxLists, smallCaps)}`;
  }
  if (
    [
      "office:annotation",
      // Impress saves slide comments in its own namespace and shows them only as markers.
      "{http://openoffice.org/2009/office}annotation",
      "presentation:notes",
      "svg:title",
      "svg:desc",
      "text:tracked-changes",
      "office:scripts",
      "text:script",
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
    ["none", "printer"].includes(node.attrs["drawooo:display"]?.trim() ?? "") ||
    odfHiddenLayers.has(node.attrs["draw:layer"] ?? "")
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
  const runs: [string, boolean][] = [];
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
  const nextList: typeof list =
    node.name === "text:list"
      ? [node.attrs["text:style-name"] || list[0], list[1] + 1, list[2], list[3]]
      : node.name === "text:list-item" || node.name === "text:list-header"
        ? list
        : ["", 0];
  // A list shares the last number of each lower level with the lists that continue it.
  if (node.name === "text:list" && !list[1]) {
    const styleLists = `\n${nextList[0]}`;
    const continued = node.attrs["text:continue-numbering"] === "true" ? styleLists : "";
    nextList[2] = subLists.get(node.attrs["text:continue-list"] ?? continued) ?? [];
    nextList[3] = [...nextList[2]];
    for (const key of [styleLists, node.attrs["xml:id"]]) if (key) subLists.set(key, nextList[2]);
  }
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
  const style =
    node.name === "text:span" || paragraph
      ? odfStyleMarks(listStyles, paragraph ? "paragraph" : "text", node.attrs["text:style-name"])
      : node.name.startsWith("draw:") && node.attrs["draw:style-name"]
        ? odfStyleMarks(listStyles, "graphic", node.attrs["draw:style-name"])
        : node.name.startsWith("draw:") && node.attrs["presentation:style-name"]
          ? odfStyleMarks(listStyles, "presentation", node.attrs["presentation:style-name"])
          : undefined;
  // A drawing drops the formatting of the text it is anchored in; its paragraphs inherit the shape's.
  const drawing = node.name.startsWith("draw:") && node.name !== "draw:text-box";
  const childScript = style?.script !== undefined ? style.script : drawing ? null : script;
  const inherited = drawing ? [] : decorations;
  const childSymbol = style?.symbol ?? (!drawing && symbol);
  const childCaps = style?.caps ?? (!drawing && caps);
  const childSmallCaps = style?.smallCaps ?? (!drawing && smallCaps);
  const childDecorations = style
    ? (["u", "s"] as const).filter(
        (mark) =>
          !style.off.includes(mark) && (style.marks.includes(mark) || inherited.includes(mark)),
      )
    : inherited;
  const inline = paragraph || node.name === "text:span";
  // Impress counts a shape's or table cell's numbered lists as one run, over plain paragraphs, until a bullet
  // list or another number format or start value breaks it.
  const odpRun = "\nodp";
  const endOdpRun = () =>
    listEnds.forEach((_, key) => key.startsWith(odpRun) && listEnds.delete(key));
  if (odfSlide && (node.name.startsWith("draw:") || node.name === "table:table-cell")) endOdpRun();
  // Lower levels start again under an item with its own number.
  if (node.name === "text:list-item" && !odfMarkerlessItem(node))
    for (const ends of [list[2], list[3]]) ends?.splice(list[1] + 1);
  // Links render as their contents, so a frame inside one is still split out of these marks.
  for (const child of inline
    ? node.children.flatMap((item) => (item.name === "text:a" ? item.children : [item]))
    : node.children) {
    const html = await odfHtml(
      child,
      archive,
      listStyles,
      childImageAlt,
      repeatedRow,
      nextList,
      numberingLevel,
      listEnds,
      childHidden,
      childScript,
      childDecorations,
      childSymbol,
      childCaps,
      // Writer counts the lists in text boxes and shapes apart from those in the body.
      node.name.startsWith("draw:") ? boxLists : subLists,
      boxLists,
      childSmallCaps,
    );
    children += html;
    // A frame's paragraphs keep their own style, as in Writer: inside <strong> the browser would rebuild
    // it around them, so frames sit outside the marks of the paragraph or span they are anchored in.
    // Writer gives a frame inside formatted text a span of its own.
    const frame =
      inline &&
      (child.name.startsWith("draw:") ||
        (child.name === "text:span" &&
          child.children.length > 0 &&
          child.children.every((item) => item.name.startsWith("draw:"))));
    const last = runs.at(-1);
    if (last && last[1] === frame) last[0] += html;
    else if (html) runs.push([html, frame]);
  }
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
  if (tag === "span" && (childHidden || !children)) return children;
  const { marks, normalWeight, normalStyle } = style ?? {
    marks: [],
    normalWeight: false,
    normalStyle: false,
  };
  // Writer's heading styles are bold; a <strong> inside an already bold heading would render heavier.
  const wrap = (inner: string) =>
    marks
      .filter((mark) => mark === "em" || (mark === "strong" && node.name !== "text:h"))
      .reduceRight((value, mark) => `<${mark}>${value}</${mark}>`, inner);
  const content = runs.length
    ? runs.map(([html, frame]) => (frame ? html : wrap(html))).join("")
    : wrap(children);
  if (!tag) {
    reserveMarkup(content.length - children.length);
    return content;
  }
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
  // Word marks every sub-list as continued, so one counts on only from the lists under its own item.
  const continuedSubList = continueNumbering === "true" && nextList[1] > 1;
  const continueKey =
    node.attrs["text:continue-list"] ??
    (continueNumbering === "true" && !continuedSubList
      ? styleKey
      : odpList && continueNumbering === undefined
        ? odpKey
        : undefined);
  const carried =
    continueNumbering === "false" ? undefined : list[continuedSubList ? 2 : 3]?.[nextList[1]];
  const subEnd = carried?.style === nextList[0] ? carried.last : undefined;
  const continuedFrom = numberingLevel && (continueKey ? listEnds.get(continueKey) : subEnd);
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
  if (node.name === "text:list" && nextList[2]) {
    nextList[2][nextList[1]] = {
      style: nextList[0],
      last: numberingLevel && listEnds.get(styleKey),
    };
    // Only the first sub-list at a level counts on from the list before the break.
    delete nextList[3]?.[nextList[1]];
  }
  if (odpList && !numberingLevel) endOdpRun();
  let attributes = start === undefined ? "" : ` ${tag === "ol" ? "start" : "value"}="${start}"`;
  if (normalWeight) attributes += " data-odf-normal-weight";
  if (normalStyle) attributes += " data-odf-normal-style";
  if (numberStyle?.attrs["style:num-format"] === "") attributes += " data-odf-unmarked";
  const format = numberingLevel?.attrs["style:num-format"] ?? "";
  if (/^[aAiI]$/.test(format)) attributes += ` type="${format}"`;
  // Word's letters go aa, bb, cc after z; the browser's own go aa, ab, ac.
  if (/^a$/i.test(format) && numberingLevel?.attrs["style:num-letter-sync"]?.trim() === "true")
    attributes += ` data-odf-format="${format.repeat(2)}"`;
  // Writer draws a level's own prefix and suffix around each number, as in "(i)" or "1)".
  const [prefix = "", suffix] = ["style:num-prefix", "style:num-suffix"].map(
    (name) => orderedLevel?.attrs[name],
  );
  if (tag === "li" && orderedLevel && (prefix || (suffix ?? ".") !== "."))
    attributes += ` data-odf-prefix="${escape(prefix)}" data-odf-suffix="${escape(suffix ?? "")}" data-odf-format="${escape(orderedLevel.attrs["style:num-format"] ?? "")}"`;
  // A task list uses ☐, ☑ or ☒ as its bullets; an item can override the style of its list.
  const bulletChar =
    tag === "li" && !orderedLevel
      ? listStyles
          .get(node.attrs["text:style-override"] || list[0])
          ?.children.find(
            (entry) =>
              entry.name === "text:list-level-style-bullet" &&
              entry.attrs["text:level"] === String(list[1]),
          )?.attrs["text:bullet-char"]
      : undefined;
  if (bulletChar && /^[\u2610-\u2612]$/.test(bulletChar))
    attributes += ` data-odf-bullet="${bulletChar}"`;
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
  // A line break that ends a paragraph gives it one more, empty line in Writer; a <br> that ends a block draws none.
  const endsInBreak = paragraph && /<br>(?:<\/(?:span|strong|em|u|s|sub|sup)>)*$/.test(content);
  const markup = `<${tag}${attributes}>${blank ? "<br>" : endsInBreak ? `${content}<br>` : content}</${tag}>`;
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
): Promise<Extract<OfficeWorkerResult, { type: "document" | "ods" }>> {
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
        const signedNumberColumns: Record<number, number[]> = {};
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
          const signedColumns: number[] = [];
          let column = 0;
          for (const cell of row.children.filter((child) =>
            ["table:table-cell", "table:covered-table-cell"].includes(child.name),
          )) {
            const display = odsCellText(cell, textStyles);
            const value =
              cell.name === "table:covered-table-cell" ||
              // An empty display paragraph is how Calc stores a value its number format hides.
              (!display &&
                cell.children.some((child) => child.name === "text:p" && !child.children.length))
                ? ""
                : display ||
                  cell.attrs["office:value"] ||
                  cell.attrs["office:date-value"] ||
                  cell.attrs["office:time-value"] ||
                  cell.attrs["office:boolean-value"] ||
                  cell.attrs["office:string-value"] ||
                  "";
            const end = odsColumnRunEnd(cell, column);
            if ((columnIndexes[cells.length] ?? Infinity) < end && value.length > 10_000)
              throw new PreviewError({ code: "ods-cell-too-large" });
            const type = cell.attrs["office:value-type"];
            const signedNumber =
              (type === "float" || type === "percentage" || type === "currency") &&
              isSignedNumberDisplay(value);
            while ((columnIndexes[cells.length] ?? Infinity) < end) {
              if (signedNumber) signedColumns.push(cells.length);
              cells.push(value);
            }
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
            if (signedColumns.length) signedNumberColumns[rows.length] = signedColumns;
            rows.push(cells);
            rowIndexes.push(firstRow + i);
          }
        }
        return {
          name: table.attrs["table:name"]?.trim() ? table.attrs["table:name"] : undefined,
          rows,
          signedNumberColumns,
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
  // Named styles live in styles.xml; it only decides list markers, marks and hidden text, so a bad part loses them.
  let named: XmlNode[] = [];
  let fontFaces: XmlNode[] = [];
  odfHiddenLayers = new Set();
  const styles = await archive.file("styles.xml")?.async("uint8array");
  try {
    if (styles?.length) {
      const stylesRoot = parseXml(officeXmlDecoder(styles).decode(styles));
      named = find(stylesRoot, "office:styles");
      fontFaces = find(stylesRoot, "style:font-face");
      if (kind === "odp")
        for (const layer of find(stylesRoot, "draw:layer"))
          if (
            layer.attrs["draw:name"] &&
            ["none", "printer"].includes(layer.attrs["draw:display"]?.trim() ?? "")
          )
            odfHiddenLayers.add(layer.attrs["draw:name"]);
    }
  } catch (cause) {
    if (!isPreviewError(cause) && !(cause instanceof RangeError)) throw cause;
  }
  for (const style of [...named, root].flatMap((part) =>
    find(part, "text:list-style", "office:body"),
  ))
    if (style.attrs["style:name"]) listStyles.set(style.attrs["style:name"], style);
  for (const face of [...fontFaces, ...find(root, "style:font-face", "office:body")])
    if (face.attrs["style:name"]) listStyles.set(`font\n${face.attrs["style:name"]}`, face);
  for (const [prefix, part] of [
    ...named.map((part) => ["common", part] as const),
    ["auto", root] as const,
  ])
    for (const style of find(part, "style:style", "office:body")) {
      const family = style.attrs["style:family"];
      if (
        (family === "text" ||
          family === "paragraph" ||
          family === "graphic" ||
          family === "presentation") &&
        style.attrs["style:name"]
      )
        listStyles.set(`${prefix}\n${family}\n${style.attrs["style:name"]}`, style);
    }
  const rendered = [];
  for (const page of pages) {
    odfSlide = kind === "odp" ? rendered.length + 1 : 0;
    odfPageName = page.attrs["draw:name"]?.trim() ?? "";
    const html = await odfHtml(page, archive, listStyles);
    rendered.push({
      title: page.attrs["draw:name"]?.trim() ? page.attrs["draw:name"] : undefined,
      html: odfNotes.length
        ? `${html}${boundedMarkup("<hr>")}${odfNotes.splice(0).join("")}`
        : html,
    });
  }
  return { type: "document", navigation: kind === "odp" ? "slide" : "page", pages: rendered };
}
const NOTEBOOK_TEXT_LIMIT = 256_000;
function notebookText(value: unknown, limit = NOTEBOOK_TEXT_LIMIT): string {
  const result = joinNotebookText(value);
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
// parseXml caps an SVG's elements and refuses entity definitions. Whether it can be drawn is only
// known once the browser loads it.
function svgFits(svg: string) {
  if (!svg || new TextEncoder().encode(svg).length > 4 * 1024 * 1024) return false;
  try {
    parseXml(svg);
    return true;
  } catch {
    return false;
  }
}
function notebookOutputText(output: Record<string, unknown>, data: Record<string, unknown>) {
  // Jupyter writes an empty or control-only text/plain beside the Markdown it renders.
  const plain = terminalOutputPlainText(notebookText(data["text/plain"]));
  const trimmedPlain = plain.trim();
  const plainIsBlank = !trimmedPlain;
  if (!plainIsBlank && output.text == null && output.output_type !== "stream") {
    // fastai clears a finished progress bar by saving empty HTML, so there is nothing to show.
    if (
      trimmedPlain === "<IPython.core.display.HTML object>" &&
      Object.keys(data).length === 2 &&
      data["text/html"] != null &&
      !notebookText(data["text/html"]).trim()
    )
      return "";
    if (trimmedPlain === "<IPython.display.GeoJSON object>") {
      return notebookJsonText(data["application/geo+json"], NOTEBOOK_TEXT_LIMIT) || plain;
    }
    const label = /^<IPython\.core\.display\.(JSON|Markdown|Math|Latex) object>$/.exec(
      trimmedPlain,
    );
    if (label?.[1] === "JSON") {
      return notebookJsonText(data["application/json"], NOTEBOOK_TEXT_LIMIT) || plain;
    }
    if (label) {
      // This source is optional; when oversized, keep the label instead of failing the preview.
      const mime = label[1] === "Markdown" ? "text/markdown" : "text/latex";
      const raw = notebookText(data[mime], Infinity);
      const source = raw.length > NOTEBOOK_TEXT_LIMIT ? "" : terminalOutputPlainText(raw);
      if (source.trim()) return source;
    }
    return plain;
  }
  // Oversized LaTeX is left out instead of failing the preview.
  const latexFits = notebookText(data["text/latex"], Infinity).length <= NOTEBOOK_TEXT_LIMIT;
  const raw = notebookText(
    output.text ??
      (plainIsBlank ? undefined : data["text/plain"]) ??
      data["text/markdown"] ??
      (latexFits ? data["text/latex"] : undefined) ??
      tracebackLines(output.traceback),
  );
  const text = terminalOutputPlainText(raw);
  if (text.trim()) return text;
  if (output.output_type !== "error") {
    return notebookJsonText(data["application/json"], NOTEBOOK_TEXT_LIMIT);
  }
  const summary = [output.ename, output.evalue]
    .filter((part) => typeof part === "string")
    .map((part) => terminalOutputPlainText(notebookText(part)))
    .filter((part) => part.trim().length > 0)
    .join(": ");
  return summary;
}
const DOTNET_LANGUAGES = new Map(
  Object.entries({ csharp: "C#", fsharp: "F#", pwsh: "PowerShell" }),
);
/** .NET notebooks mix languages, so each code cell saves the name of the kernel that runs it. */
function dotnetCellLanguage(cell: Record<string, unknown>) {
  const { polyglot_notebook, dotnet_interactive } = record(cell.metadata);
  const saved = record(polyglot_notebook).kernelName ?? record(dotnet_interactive).language;
  if (cell.cell_type !== "code" || !saved || typeof saved !== "string") return undefined;
  // A connected database is a kernel of its own, such as "sql-sales".
  return DOTNET_LANGUAGES.get(saved) ?? saved.replace(/^(kql|sql)-.+/, "$1").slice(0, 40);
}
export function openNotebook(bytes: ArrayBuffer): OfficeWorkerResult {
  const notebook = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  if (notebook.nbformat !== 4 || !Array.isArray(notebook.cells) || notebook.cells.length > 500)
    throw new PreviewError({ code: "notebook-unsupported" });
  const metadata = record(notebook.metadata);
  const kernelspec = record(metadata.kernelspec);
  const kernelName = typeof kernelspec.name === "string" ? kernelspec.name.toLowerCase() : "";
  const isDotnet = kernelName.startsWith(".net-");
  const explicitLanguage = [
    // VS Code can save "polyglot-notebook" or "python" as a .NET notebook's language_info.
    isDotnet && kernelspec.language,
    !kernelName && notebook.cells.map((cell) => dotnetCellLanguage(record(cell))).find(Boolean),
    record(metadata.language_info).name,
    kernelspec.language,
  ].find((value): value is string => typeof value === "string" && value !== "");
  // ipykernel names its kernel "python3"; IJulia writes "julia-<spec>-<debug>-<major>.<minor>".
  const language =
    (
      explicitLanguage ??
      (kernelName === "python3" ? "python" : /^julia(?:-|$)/.test(kernelName) ? "julia" : "")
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
      // A notebook moved to another kernel, such as Python, can keep stale .NET languages.
      language: isDotnet || !kernelName ? dotnetCellLanguage(cell) : undefined,
      images:
        cell.cell_type === "markdown"
          ? notebookAttachedImages(cell.attachments, base64ImageFits)
          : undefined,
      outputs: Array.from(groups, (group) => {
        if (group.kind === "stream") {
          return {
            kind: "text" as const,
            text: terminalOutputPlainText(group.text),
          };
        }
        const output = record(group.output);
        const data = record(output.data);
        const image = notebookImage(data, base64ImageFits, () => {
          throw new PreviewError({ code: "notebook-cell-too-large" });
        });
        if (image) {
          // This text is optional; when oversized, keep the image instead of failing the preview.
          const raw = notebookText(data["text/plain"], Infinity);
          return {
            kind: "image" as const,
            text: image,
            fallback: raw.length > NOTEBOOK_TEXT_LIMIT ? "" : terminalOutputPlainText(raw),
          };
        }
        const html = notebookText(data["text/html"]);
        if (html.trim() && htmlImagesFit(html)) return { kind: "html" as const, text: html };
        // An <img> runs no scripts and loads no URLs, so a saved diagram can be drawn as it is.
        const svg = notebookText(data["image/svg+xml"], Infinity)
          .trim()
          .replaceAll(/\p{Cs}/gu, "\ufffd");
        const text = notebookOutputText(output, data);
        return svgFits(svg)
          ? {
              kind: "image" as const,
              text: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
              fallback: text,
            }
          : { kind: "text" as const, text };
      }).filter((output) => output.text.trim().length > 0),
    };
  });
  return { type: "notebook", language, cells };
}

const RTF_UNDERLINE_WORD =
  /^(?:ul|uld|uldash|uldashd|uldashdd|uldb|ulhair|ulhwave|ulldash|ulth|ulthd|ulthdash|ulthdashd|ulthdashdd|ulthldash|ululdbwave|ulw|ulwave)$/;

// Text on either side of these belongs to different paragraphs, cells or pages.
const RTF_LINE_SCOPE_END = /^(?:cell|nestcell|row|nestrow|sect|column|page)$/;

// LibreOffice saves ruby text as EQ \\o\\ad(\\s\\up 9(reading),base) with an empty result.
// Only formatting, escapes and plain \u characters may be in it: breaks, notes and nested fields
// would change the text around the field. No two alternatives may match the same text, or a field
// with many formatting words takes exponential time.
const RTF_FORMAT = String.raw`\\(?:a?[bfi]|a?fs|f?cs|c[bf]|uc|ul[a-z]*|strike|up|dn|super|sub|nosupersub|plain|lang[a-z]*|kerning|expnd(?:tw)?|charscalex|highlight|noproof|rtlch|ltrch|loch|hich|dbch|(?:ins|char|del)?rsid)-?\d*(?![\w-])`;
const RTF_EMPTY_EQ_FIELD = new RegExp(
  String.raw`^(?:${RTF_FORMAT}|[\s{}])*EQ (?:${RTF_FORMAT}|\\(?:[\\{}~_-]|'(?!0)|u(?!(?:0*(?:9|1[03]|823[23]|6554[569])|-0*(?:5730[34]|6552[367]))\D)-?0*[1-9]\d{0,4}(?!\d))|[^\\])*\{\\fldrslt(?:${RTF_FORMAT}|\s|\{(?:${RTF_FORMAT}|\s)*\})*\}\s*\}`,
);
const RTF_RUBY =
  /^ *EQ (?=.*\) *$)(?:[^\\]|\\(?!o))*\\o(?:\\a[lcrd])?\(\\s\\up ?\d+\((.+?)\),(.+)\) *$/;

export function openRtf(bytes: ArrayBuffer): OfficeWorkerResult {
  // Keep byte offsets intact for binary destinations and multibyte code pages.
  const input = new Uint8Array(bytes);
  // Widen 0x00-0xFF directly; WHATWG latin1/iso-8859-1 remaps 0x80-0x9F via Windows-1252.
  const source = new TextDecoder("utf-16le").decode(new Uint16Array(input));
  if (!source.startsWith("{\\rtf")) throw new PreviewError({ code: "rtf-invalid" });
  let state = {
    skip: false,
    nestedTableProperties: false,
    // \v and \deleted written in the run win over its character style's.
    deleted: undefined as boolean | undefined,
    hiddenText: undefined as boolean | undefined,
    styleDeleted: false,
    styleHidden: false,
    // The enclosing group's style flags, for a style that sets neither.
    inheritedDeleted: false,
    inheritedHidden: false,
    stylesheet: false,
    definedStyle: undefined as RtfCharacterStyle | undefined,
    paragraph: { inTable: false } as RtfParagraph,
    lineStart: 0,
    // Where the html of an open EQ field's code starts.
    equationStart: undefined as number | undefined,
    // A text box in a cell stays in that cell after its own \pard.
    storyInTable: false,
    pageBreakBefore: false,
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    caps: false,
    smallCaps: false,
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
  const characterStyles = new Map<number, RtfCharacterStyle>();
  const fontCharsets = new Map<number, RtfDecoder>();
  const fontCodePages = new Map<number, RtfDecoder>();
  // Word writes its Symbol and Wingdings list bullets as bytes in a symbol font (\fcharset2).
  const symbolFonts = new Set<number>();
  const symbolNamedFonts = new Set<number>();
  // A font entry's own text up to its ";", not its nested {\*\panose} or {\*\falt} groups.
  let fontName: { depth: number; text: string } | undefined;
  const symbolCharacter = (code: number) =>
    symbolNamedFonts.has(state.font) ? symbolGlyph(code) : undefined;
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
  // A table cell's lines share its column, so the row stays on one line.
  const lineBreak = () => (state.paragraph.inTable ? " " : "<br>");
  // \pard and \intbl can follow the text they format, so the text before each \line or encoded
  // line break waits here until its paragraph ends.
  const heldLines: { html: string; end: string; paragraph: RtfParagraph }[] = [];
  const holdLine = (end = "<br>") => {
    heldLines.push({ html, end, paragraph: state.paragraph });
    // Count each break as a space until its paragraph ends.
    completedLength += html.length + 1;
    html = "";
  };
  const checkLength = () => {
    if (completedLength + html.length + run.length > 8 * 1024 * 1024)
      throw new PreviewError({ code: "rtf-too-much-content" });
  };
  const resolveLines = () => {
    if (heldLines.length <= state.lineStart) return;
    let resolved = "";
    for (let i = state.lineStart; i < heldLines.length; i++) {
      const line = heldLines[i]!;
      resolved += line.html + (isRtfTableParagraph(line.paragraph) ? " " : line.end);
      completedLength -= line.html.length + 1;
    }
    html = resolved + html;
    heldLines.length = state.lineStart;
    checkLength();
  };
  const finishPage = () => {
    // A page break consumes pending lines from every enclosing text box.
    if (state.lineStart) {
      for (const group of stack) group.lineStart = 0;
      state.lineStart = 0;
    }
    resolveLines();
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
  // Where the run's Symbol glyphs that have a capital start and end. \caps and \scaps leave them
  // as written: Symbol's m is μ, and its capital Μ reads as an M.
  const symbols: number[] = [];
  const addSymbol = (glyph: string) => {
    if (glyph.toUpperCase() !== glyph) {
      if (symbols.at(-1) === run.length) symbols.pop();
      else symbols.push(run.length);
      symbols.push(run.length + glyph.length);
    }
    run += glyph;
  };
  // Marks those glyphs in a run whose other text capitals change, or returns undefined when
  // capitals change nothing else, so such a run needs no markup at all.
  const markSymbols = () => {
    const cased = (text: string) => {
      const letters = text.replaceAll(/&\w+;/g, "");
      return letters.toUpperCase() !== letters;
    };
    let marked = "";
    let end = 0;
    let open = false;
    let changed = false;
    for (let i = 0; i < symbols.length; i += 2) {
      const between = run.slice(end, symbols[i]);
      if (cased(between)) {
        changed = true;
        if (open) marked += "</span>";
        open = false;
      }
      marked += between;
      if (!open) marked += "<span data-rtf-symbol>";
      open = true;
      end = symbols[i + 1]!;
      marked += run.slice(symbols[i], end);
    }
    const rest = run.slice(end);
    return changed || cased(rest) ? `${marked}</span>${rest}` : undefined;
  };
  let fallback = 0;
  // \pagebb lasts until \pard or the end of its group, so a paragraph that still has it when its
  // first output arrives starts a page.
  let paragraphStarted = false;
  const startParagraph = () => {
    if (paragraphStarted || noteDepth !== undefined) return;
    paragraphStarted = true;
    if (html && state.pageBreakBefore) finishPage();
  };
  const endParagraph = () => {
    resolveLines();
    if (noteDepth === undefined) paragraphStarted = false;
  };
  const hidden = (run = state) =>
    run.skip || (run.deleted ?? run.styleDeleted) || (run.hiddenText ?? run.styleHidden);
  const encoded = new Uint8Array(bytes.byteLength);
  let encodedLength = 0;
  const textRun = /[^\\{}\r\n]*/y;
  const decodeBytes = () => {
    if (!encodedLength) return;
    const decoder = fontCodePages.get(state.font) ?? fontCharsets.get(state.font) ?? state.decoder;
    // In a \fcharset2 Symbol font each byte is a glyph number, not a letter.
    if (symbolFonts.has(state.font) && symbolNamedFonts.has(state.font))
      for (const byte of encoded.subarray(0, encodedLength)) {
        const glyph = symbolGlyph(0xf000 + byte);
        if (glyph) addSymbol(escape(glyph));
        else run += escape(decoder.decode(Uint8Array.of(byte)));
      }
    else run += escape(decoder.decode(encoded.subarray(0, encodedLength)));
    encodedLength = 0;
  };
  const flush = () => {
    decodeBytes();
    checkLength();
    if (!run) return;
    const capitals = state.caps || (state.smallCaps && !symbolNamedFonts.has(state.font));
    const marked = capitals && symbols.length ? markSymbols() : run;
    symbols.length = 0;
    let span = marked ?? run;
    if (state.bold) span = `<strong>${span}</strong>`;
    if (state.italic) span = `<em>${span}</em>`;
    if (state.underline) span = `<u>${span}</u>`;
    if (state.strike) span = `<s>${span}</s>`;
    // CSS capitals keep the author's letters in the text, and entities such as &amp; intact.
    if (state.caps && marked !== undefined) span = `<span data-rtf-caps>${span}</span>`;
    // Small caps would turn a Symbol font's μ into a capital Μ.
    if (state.smallCaps && !symbolNamedFonts.has(state.font) && marked !== undefined)
      span = `<span data-rtf-small-caps>${span}</span>`;
    if (state.script) span = `<${state.script}>${span}</${state.script}>`;
    html += span;
    run = "";
  };
  const emit = (value: string, skip = hidden(), symbol = false) => {
    if (fallback > 0) {
      fallback--;
      return;
    }
    if (skip) return;
    startParagraph();
    if (value === "\n" || value === "\r") {
      flush();
      holdLine(value);
      return;
    }
    decodeBytes();
    if (symbol) addSymbol(escape(value));
    else run += escape(value);
    checkLength();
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
    else if (value === 10 || value === 13) emit(String.fromCharCode(value));
    else if (fallback > 0) fallback--;
    else if (!hidden()) {
      startParagraph();
      encoded[encodedLength++] = value;
    }
  };
  const nestedTablePropertiesHeader = /[\r\n]*\\\*[\r\n]*\\nesttableprops(?![A-Za-z])/y;
  // OpenOffice and StarWriter star the character style of a text run: {\*\cs7 text}.
  const keptOptionalDestination = /\*[\r\n]*\\(?:(?:shpinst|do|footnote)(?![A-Za-z])|cs-?\d)/y;
  // \upr pairs an ANSI group with a {\*\ud} Unicode group; find where the Unicode text starts.
  const rtfToken = /[{}]|\\(?:bin(\d+) ?|[^])/g;
  const unicodeHeader = /[\r\n]*\{[\r\n]*\\\*[\r\n]*\\ud(?![A-Za-z]|-?\d) ?/y;
  // A MACROBUTTON field's text follows this header; (?![ \r\n]) keeps a failed match linear.
  const macroButtonHeader =
    /^ *MACROBUTTON +[^\s\\{}]+ [ \r\n]*(?![ \r\n])(?=(?:[^\\{}]|\\[^])*\}\})/;
  const formFieldChoice = rtfFormFieldChoices(source, characterStyles);
  let shownChoice: ReturnType<typeof formFieldChoice>;
  const unicodeBody = (start: number) => {
    let depth = 0;
    rtfToken.lastIndex = start;
    for (let token; (token = rtfToken.exec(source)) && (depth || token[0] === "{");) {
      if (token[0] === "{") depth++;
      else if (token[1]) rtfToken.lastIndex += Number(token[1]);
      else if (token[0] === "}" && !--depth) {
        unicodeHeader.lastIndex = rtfToken.lastIndex;
        return unicodeHeader.test(source) ? unicodeHeader.lastIndex : undefined;
      }
    }
  };
  const enterGroup = () => {
    if (stack.length > 100) throw new PreviewError({ code: "rtf-too-deep" });
    stack.push({ ...state });
    state.paragraph = { inTable: state.paragraph.inTable };
    state.definedStyle = undefined;
    state.inheritedDeleted = state.styleDeleted;
    state.inheritedHidden = state.styleHidden;
  };
  for (let i = 0; i < source.length;) {
    const char = source[i++];
    if (char === "{") {
      flush();
      fallback = 0;
      enterGroup();
      // Only this destination's own row marker can render while its contents are skipped.
      nestedTablePropertiesHeader.lastIndex = i;
      state.nestedTableProperties = !state.skip && nestedTablePropertiesHeader.test(source);
    } else if (char === "}") {
      flush();
      fallback = 0;
      if (noteDepth === stack.length) {
        resolveLines();
        notes += `<p data-rtf-whitespace>${html}</p>`;
        completedLength += html.length;
        html = noteParent;
        noteDepth = undefined;
      }
      const parent = stack.pop();
      if (!parent) throw new PreviewError({ code: "rtf-damaged" });
      if (state.paragraph.textBox) resolveLines();
      closeRtfParagraph(state.paragraph, parent.paragraph);
      const { equationStart } = state;
      state = parent;
      if (equationStart !== undefined && state.equationStart === undefined) {
        const ruby = RTF_RUBY.exec(html.slice(equationStart).replaceAll(/<[^>]*>/g, ""));
        html = html.slice(0, equationStart);
        if (ruby) run = `<ruby>${ruby[2]}<rt>${ruby[1]}</rt></ruby>`;
      }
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
        emitByte(next.charCodeAt(0));
        continue;
      }
      if (next === "*") {
        // Shape instructions, and the drawing objects used before Word 97, are optional
        // destinations, but a text box keeps its text there.
        keptOptionalDestination.lastIndex = i;
        if (!keptOptionalDestination.test(source)) state.skip = true;
        i++;
        continue;
      }
      const match = /^([a-z]+)(-?\d+)? ?/i.exec(source.slice(i));
      if (!match) {
        const character = next === "-" ? "\u00ad" : RTF_CHARACTERS.get(next!);
        if (character) emit(character);
        // A backslash before a line break is \par; TextEdit ends paragraphs this way.
        else if (next === "\n" || next === "\r") {
          if (fallback > 0) fallback--;
          else if (!hidden()) {
            startParagraph();
            html += lineBreak();
            endParagraph();
          }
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
      if (RTF_LINE_SCOPE_END.test(word!) && (!state.skip || state.nestedTableProperties))
        resolveLines();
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
        const fontDecoder = rtfFontDecoder(arg);
        if (fontDecoder) fontCharsets.set(state.font, fontDecoder);
        else if (arg === 1) fontCharsets.delete(state.font);
        else if (arg === 2) symbolFonts.add(state.font);
      } else if (word === "fontfile") state.fontFile = true;
      else if (word === "upr") {
        const body = unicodeBody(i);
        // Skip the ANSI group and enter the Unicode group as if its header were read.
        if (body !== undefined) {
          enterGroup();
          i = body;
        }
      } else if (word === "cpg" && state.fontTable && !state.fontFile) {
        const fontDecoder = rtfCodePageDecoder(arg);
        if (fontDecoder) fontCodePages.set(state.font, fontDecoder);
      } else if (word === "fldinst") {
        state.skip = true;
        // LibreOffice saves a placeholder as a MACROBUTTON field with no result; Word and LibreOffice show its text.
        const button = macroButtonHeader.exec(source.slice(i, i + 4096));
        const field = stack.at(-1);
        if (button && field && !hidden(field)) {
          startParagraph();
          decodeBytes();
          state.skip = false;
          i += button[0].length;
        } else if (field && !hidden(field)) {
          shownChoice = formFieldChoice(i);
          const glyph = typeof shownChoice === "string" ? shownChoice : rtfSymbolField(source, i);
          if (glyph) {
            // A SYMBOL field's glyph is in the Symbol font, whatever font surrounds the field.
            emit(glyph, false, typeof shownChoice !== "string");
          } else if (RTF_EMPTY_EQ_FIELD.test(source.slice(i, i + 4096))) {
            startParagraph();
            state.equationStart = html.length;
            state.skip = false;
          }
        }
      } else if (word === "ffl" && i === shownChoice) {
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
          // Doxygen writes comments and bookmark names without the \* that lets readers skip them.
          "comment",
          "bkmkstart",
          "bkmkend",
          "filetbl",
          "datastore",
          "themedata",
        ].includes(word!)
      ) {
        state.skip = true;
        if (word === "stylesheet") state.stylesheet = true;
      } else if (word === "cs" && match[2] !== undefined) {
        if (state.stylesheet) characterStyles.set(arg, (state.definedStyle = {}));
        else {
          state.styleDeleted =
            rtfStyleFlag(characterStyles, arg, "deleted") ?? state.inheritedDeleted;
          state.styleHidden =
            rtfStyleFlag(characterStyles, arg, "hiddenText") ?? state.inheritedHidden;
        }
      } else if (word === "sbasedon" && state.definedStyle) state.definedStyle.basedOn = arg;
      else if (word === "mac") state.decoder = new TextDecoder("macintosh");
      else if (word === "pc") state.decoder = rtfCodePageDecoder(437)!;
      else if (word === "pca") state.decoder = rtfCodePageDecoder(850)!;
      else if (word === "ansicpg") {
        const documentDecoder = rtfCodePageDecoder(arg);
        if (!documentDecoder) throw new PreviewError({ code: "rtf-code-page" });
        state.decoder = documentDecoder;
      } else if (word === "b") state.bold = arg !== 0;
      else if (word === "i") state.italic = arg !== 0;
      else if (RTF_UNDERLINE_WORD.test(word!)) state.underline = arg !== 0;
      else if (word === "ulnone") state.underline = false;
      else if (word === "strike" || word === "striked") state.strike = arg !== 0;
      else if (word === "caps") state.caps = arg !== 0;
      else if (word === "scaps") state.smallCaps = arg !== 0;
      else if (word === "super") state.script = "sup";
      else if (word === "sub") state.script = "sub";
      else if (word === "nosupersub") state.script = null;
      // \up and \dn raise or lower by half-points; LibreOffice writes them for x² and H₂O.
      else if (word === "up" || word === "dn")
        state.script = arg === 0 ? null : word === "up" ? "sup" : "sub";
      else if (word === "deleted") (state.definedStyle ?? state).deleted = arg !== 0;
      else if (word === "v") (state.definedStyle ?? state).hiddenText = arg !== 0;
      // \intbl is a paragraph property, so it lasts until \pard resets the paragraph.
      else if (word === "intbl" || word === "pard") {
        state.paragraph.inTable = word === "intbl" || state.storyInTable;
        if (word === "pard") state.pageBreakBefore = false;
      } else if (word === "shptxt" || word === "dptxbxtext") {
        // nestedRowEnd points into the outer lines, which stay held while the box is open.
        if (heldLines.length > state.lineStart) nestedRowEnd = -1;
        // Paragraph breaks inside the box must leave the outer paragraph pending.
        state.lineStart = heldLines.length;
        state.paragraph.textBox = true;
        state.storyInTable = state.paragraph.inTable;
      } else if (word === "plain") {
        if (state.definedStyle) state.definedStyle.deleted = state.definedStyle.hiddenText = false;
        state = {
          ...state,
          deleted: undefined,
          hiddenText: undefined,
          styleDeleted: false,
          styleHidden: false,
          inheritedDeleted: false,
          inheritedHidden: false,
          bold: false,
          italic: false,
          underline: false,
          strike: false,
          caps: false,
          smallCaps: false,
          script: null,
          font: defaultFont,
        };
      } else if (word === "uc") state.uc = Math.max(0, arg);
      // WordPad and older Word versions write list markers as \pntext.
      else if (word === "listtext" || word === "pntext") state.listText = true;
      else if (word === "u") {
        fallback = 0;
        const code = arg < 0 ? arg + 65536 : arg;
        // Chromium does not break lines at Unicode line and paragraph separators.
        if (code !== 0x2028 && code !== 0x2029) {
          const symbol = (state.listText && RTF_LIST_BULLETS.get(code)) || symbolCharacter(code);
          emit(symbol || String.fromCharCode(code), hidden(), Boolean(symbol));
        } else if (!hidden()) {
          flush();
          startParagraph();
          if (code === 0x2028) holdLine();
          else {
            html += lineBreak();
            endParagraph();
          }
        }
        fallback = state.uc;
      } else if (word === "footnote") {
        if (hidden() || noteDepth !== undefined) state.skip = true;
        else {
          resolveLines();
          [noteDepth, noteParent, html] = [stack.length, html, ""];
          state.paragraph.inTable = state.storyInTable = false;
        }
      } else if (word === "chftn" && !hidden()) {
        startParagraph();
        html += `<sup>${noteDepth === undefined ? ++noteCount : noteCount}</sup>`;
      } else if (!hidden() && word === "page" && noteDepth === undefined) finishPage();
      // \pagebb starts the paragraph on a new page when its first output arrives, so a group that
      // closes first leaves the page alone; inside a footnote html holds the note, not the page.
      else if (word === "pagebb" && noteDepth === undefined) {
        state.pageBreakBefore = arg !== 0;
      } else if (word === "cell" || word === "nestcell") emit("\t", state.skip);
      else if (word === "nestrow" && (!state.skip || state.nestedTableProperties)) {
        html += "<br>";
        nestedRowEnd = html.length;
      } else if (!state.skip && word === "row") {
        // A cell holding only a nested table ends after the nested row's break; skip its empty line.
        if (nestedRowEnd >= 0 && /^\t*$/.test(html.slice(nestedRowEnd)))
          html = html.slice(0, nestedRowEnd);
        else html += "<br>";
        nestedRowEnd = -1;
        endParagraph();
      } else if (!hidden() && word === "line") {
        startParagraph();
        holdLine();
      } else if (!hidden() && word === "par") {
        startParagraph();
        html += lineBreak();
        endParagraph();
      }
      // Writers usually end the paragraph before these breaks; a second break would add a blank line.
      // A footnote has no page of its own, so its \page is one of these breaks.
      else if (!hidden() && (word === "sect" || word === "column" || word === "page")) {
        if (html && !html.endsWith("<br>")) html += "<br>";
        endParagraph();
      } else {
        const character = RTF_TAB.test(word!) ? "\t" : RTF_CHARACTERS.get(word!);
        if (character) emit(character);
      }
    } else if (char !== "\r" && char !== "\n" && char) {
      if (fallback > 0 || state.fontTable || state.listText) {
        emitByte(char.charCodeAt(0));
        continue;
      }
      textRun.lastIndex = i;
      textRun.test(source);
      if (!hidden()) {
        startParagraph();
        encoded.set(input.subarray(i - 1, textRun.lastIndex), encodedLength);
        encodedLength += textRun.lastIndex - i + 1;
      }
      i = textRun.lastIndex;
    }
  }
  if (stack.length) throw new PreviewError({ code: "rtf-damaged" });
  flush();
  resolveLines();
  if (html || notes || !pages.length) finishPage();
  return { type: "document", navigation: "page", pages };
}
