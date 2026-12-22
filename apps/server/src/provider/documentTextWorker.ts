// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStreamConsumers from "node:stream/consumers";
import * as NodeUtil from "node:util";
import { characterEntities } from "character-entities";
import { SaxesParser, type SaxesTagPlain } from "saxes";
import * as Yauzl from "yauzl";
import {
  notebookOutputGroups,
  notebookStripEscStrings,
  notebookStreamText,
} from "@t3tools/shared/notebookOutput";
import {
  RTF_CHARACTERS,
  RTF_LIST_BULLETS,
  RTF_TAB,
  closeRtfParagraph,
  isRtfTableParagraph,
  rtfCodePageDecoder,
  rtfFontDecoder,
  rtfStyleFlag,
  rtfSymbolField,
  symbolGlyph,
  symbolText,
  type RtfCharacterStyle,
  type RtfDecoder,
  type RtfParagraph,
} from "@t3tools/shared/rtf";
import { rtfDropDownChoices } from "@t3tools/shared/rtfFormField";
import { scriptNumber } from "@t3tools/shared/scriptNumber";
import { terminalOutputPlainText } from "@t3tools/shared/terminalOutput";

const MAX_INPUT = 16 * 1024 * 1024;
const MAX_EXPANDED = 32 * 1024 * 1024;
const MAX_OUTPUT = 1_000_000;
const CELL_START = Symbol("cell-start");
const CELL_END = Symbol("cell-end");
const LINE_START = Symbol("line-start");
const PRE_START = Symbol("pre-start");
const PRE_END = Symbol("pre-end");
const THEMATIC_BREAK = Symbol("thematic-break");
const MATH_EXPRESSION_BOUNDARY = Symbol("math-expression-boundary");
const MATHML_SPACE = Symbol("mathml-space");
const RTF_NOTE_START = Symbol("rtf-note-start");
const RTF_NOTE_END = Symbol("rtf-note-end");
// Only a lone file name or path: prose can mention a path, like "Wiring is in diagrams/flow.png".
const IMAGE_FILE = /^\S+\.(?:png|jpe?g|gif|bmp|svg|webp|tiff?|emf|wmf)$/iu;
const INLINE_HIDDEN_STYLE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\s*(?:!important\s*)?(?:;|$)/i;
const EPUB_TEXT_MEDIA_TYPES = new Set(["application/xhtml+xml", "image/svg+xml"]);
const EPUB_OPS_NS = "http://www.idpf.org/2007/ops";
const MATHML_NS = "http://www.w3.org/1998/Math/MathML";
// Operators with the accent property in MathML 3, Appendix C.4.
// https://www.w3.org/TR/MathML3/appendixc.html#oper-dict.entries-table
const MATHML_ACCENTS = new Set(
  "\"'^_`~¨ª¯²³´¸¹ºˆˇˉˊˋˍ˘˙˚˜˝˷\u0302\u0311‚‛„‟″‴‵‶‷‾⁗\u20db\u20dc" +
    "←→↔↚↛↜↝↞↟↠↢↣↤↦↩↪↫↬↭↮↶↷↹↼↽⇀⇁⇄⇆⇇⇉⇋⇌⇍⇎⇏⇐⇒⇔⇚⇛⇜⇝⇠⇢⇤⇥⇦⇨⇰⇴⇶⇷⇸⇹⇺⇻⇼⇽⇾⇿" +
    "⎴⎵⏜⏝⏞⏟⏠⏡⟵⟶⟷⟸⟹⟺⟻⟼⟽⟾⟿" +
    "⤀⤁⤂⤃⤄⤅⤆⤇⤌⤍⤎⤏⤐⤑⤔⤕⤖⤗⤘⤙⤚⤛⤜⤝⤞⤟⤠⤳⤺⤻⤼⤽⥂⥃⥄⥅⥆⥇⥈⥊⥋⥎⥐⥒⥓⥚⥛⥞⥟⥢⥤⥦⥧⥨⥩⥪⥫⥬⥭⥰⥱⥲⥳⥴⥵⥶⥷⥸⥹⥺⥻⥼⥽",
);
const MATHML_ACCENT_NODES = new Set(["math", "mstyle", "mo", "mover", "munder", "munderover"]);
const MATHML_ACCENT_WRAPPERS = new Set(["mrow", "mstyle", "mpadded", "semantics"]);
const MATHML_SCRIPTS = new Set([
  "msub",
  "msup",
  "msubsup",
  "munder",
  "mover",
  "munderover",
  "mmultiscripts",
]);
const MATHML_EXPRESSIONS = new Set([
  "mfrac",
  "msup",
  "msub",
  "msubsup",
  "munder",
  "mover",
  "munderover",
  "msqrt",
  "mroot",
  "mphantom",
]);
const SVG_NS = "http://www.w3.org/2000/svg";
const ODF_DRAW_NS = "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0";
const ODF_DRAW_OOO_NS = "http://openoffice.org/2010/draw";
const ODF_LOEXT_NS = "urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0";
const ODF_PRESENTATION_NS = "urn:oasis:names:tc:opendocument:xmlns:presentation:1.0";
const ODF_STYLE_NS = "urn:oasis:names:tc:opendocument:xmlns:style:1.0";
const ODF_TABLE_NS = "urn:oasis:names:tc:opendocument:xmlns:table:1.0";
const ODF_TEXT_NS = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
const ODF_FO_NS = "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0";
const ODF_FORM_NS = "urn:oasis:names:tc:opendocument:xmlns:form:1.0";
const ODF_SVG_NS = "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0";
const ODF_OFF_SCREEN_DISPLAY = /^[\t\n\r ]*(?:none|printer)[\t\n\r ]*$/u;
const ODP_NOTES_PLACEHOLDERS = new Set(["page", "page-number", "date-time", "header", "footer"]);
const XML_SCHEMA_TRUE = /^[\t\n\r ]*(?:true|1)[\t\n\r ]*$/u;
type ColumnGap = { columnGap: number };

type TextPart =
  | string
  | typeof CELL_START
  | typeof CELL_END
  | typeof LINE_START
  | typeof PRE_START
  | typeof PRE_END
  | typeof THEMATIC_BREAK
  | typeof MATH_EXPRESSION_BOUNDARY
  | typeof MATHML_SPACE
  | typeof RTF_NOTE_START
  | typeof RTF_NOTE_END
  | ColumnGap
  | { imageDescription: string }
  | { fallback: string }
  | { notebookCell: string; source: Iterable<string>; outputs: Iterable<string> };

const NOTEBOOK_OUTPUT_HEADING = "Output:\n";
const NOTEBOOK_OUTPUT_TEXT = /[^\s\0]/u;

const TRUNCATED = "\n\n[Extracted text truncated at document extraction limits.]";
const TRAILING_HIGH_SURROGATE = /[\uD800-\uDBFF]$/;
// Parts the document never displays, such as the XHTML head and tracked deletions.
const HIDDEN = new Set([
  "head",
  "script",
  "style",
  "binary-data",
  "tracked-changes",
  // An OpenDocument index keeps its templates beside the generated index; only the latter is content.
  "table-of-content-source",
  "illustration-index-source",
  "table-index-source",
  "object-index-source",
  "user-index-source",
  "alphabetical-index-source",
  "bibliography-source",
]);

// oxlint-disable-next-line effecttsgo/extends-native-error -- this worker loads no Effect runtime; Truncation is a local throw sentinel.
class Truncation extends Error {}

interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: Array<XmlNode | string>;
  /** Set on the root of a partial part that passed the node limit; the rest was not read. */
  truncated?: boolean;
  imageDescription?: string;
  spaceCount?: number;
  hasText?: boolean;
  mathExpression?: boolean;
  epubTable?: boolean;
  mathmlStyle?: boolean;
  mathmlScriptBase?: XmlNode;
  mathmlFirstChildSeen?: boolean;
  mathmlTablePart?: "mtable" | "mtr" | "mtd";
  quotedMathmlCell?: boolean;
  mathmlFenced?: boolean;
  epubBlock?: boolean;
  epubSvg?: boolean;
  epubSvgText?: boolean;
  epubSvgLabelBreak?: boolean;
  epubScript?: "superscript" | "subscript" | undefined;
  odfInlineParagraphs?: boolean;
  odfFloating?: boolean;
  odtTable?: boolean;
  odfParagraphHidden?: boolean;
  odfStyleHidden?: boolean;
  odfSpanHidden?: boolean;
  odfScript?: OdfScript;
  odfSymbol?: boolean;
  /** A list item's ☐, ☑ or ☒ until its first paragraph takes it. */
  odfTaskBullet?: string | undefined;
  odfSlideName?: string;
  odfSlideNameField?: boolean;
  odfControl?: boolean;
}

// ODF 1.3 Part 3 §6.1.2: paragraph character data turns TAB, CR and LF into spaces, collapses
// space runs and trims the ends; only <text:s>, <text:tab> and <text:line-break> keep literal ones.
function collapseOdfWhitespace(paragraph: XmlNode) {
  let afterSpace = true;
  let afterHardSpace = false;
  let tail: { node: XmlNode; index: number; value: string } | undefined;
  const visit = (node: XmlNode) => {
    for (const [index, child] of node.children.entries()) {
      if (typeof child !== "string") {
        if (HIDDEN.has(child.name)) continue;
        if (
          child.spaceCount === undefined &&
          child.imageDescription === undefined &&
          !["tab", "line-break", "p", "h"].includes(child.name)
        )
          visit(child);
        else {
          afterHardSpace =
            child.imageDescription === undefined && child.name !== "p" && child.name !== "h";
          // An inline control's padding gives way to the hard space Writer saves beside it.
          if (afterHardSpace && afterSpace && tail?.node.odfControl)
            tail.node.children[tail.index] = tail.value.slice(0, -1);
          afterSpace = false;
          tail = undefined;
        }
        continue;
      }
      let value = child.replaceAll(/[ \t\r\n]+/g, " ");
      if ((afterSpace || (afterHardSpace && node.odfControl)) && value.startsWith(" "))
        value = value.slice(1);
      if (value) {
        afterHardSpace = false;
        afterSpace = value.endsWith(" ");
        tail = { node, index, value };
      }
      node.children[index] = value;
    }
  };
  visit(paragraph);
  if (tail && afterSpace) tail.node.children[tail.index] = tail.value.slice(0, -1);
}

function separateRubyReadings(ruby: XmlNode) {
  const parts = ruby.children.filter((part) =>
    typeof part === "string"
      ? part.trim() !== ""
      : !HIDDEN.has(part.name) && (part.name !== "rp" || part.hasText),
  );
  const isFallback = (part: XmlNode | string | undefined) =>
    typeof part !== "string" && part?.name === "rp";
  for (const [index, part] of parts.entries()) {
    if (typeof part === "string" || (part.name !== "rt" && part.name !== "rtc") || !part.hasText)
      continue;
    const rtc = part.name === "rtc";
    if (rtc && part.children.some(isFallback)) continue;
    const before = isFallback(parts[index - 1]);
    const after = isFallback(parts[index + 1]);
    // A lone <rp> beside an <rtc> closes or opens the <rt> brackets next to it.
    if (rtc ? before && after : before || after) continue;
    part.children.unshift("(");
    part.children.push(")");
  }
}

function namespaceOf(tagName: string, scope: readonly XmlNode[]) {
  const colon = tagName.lastIndexOf(":");
  const binding = colon === -1 ? "xmlns" : `xmlns:${tagName.slice(0, colon)}`;
  return scope.findLast((node) => Object.hasOwn(node.attrs, binding))?.attrs[binding];
}

// Writer saves a form time field's value as a duration, such as PT9H5M12S, and midnight as P0D.
function formatOdfFormTime(raw: string) {
  if (raw === "P0D") return "00:00";
  const time = /^PT(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.(\d+))?S)?$/.exec(raw);
  if (!time) return raw;
  const [, hours = "0", minutes = "0", seconds, fraction = ""] = time;
  if (Number(hours) >= 24 || Number(minutes) >= 60 || Number(seconds ?? 0) >= 60) return raw;
  const clock = `${hours.padStart(2, "0")}:${minutes.padStart(2, "0")}`;
  if (seconds === undefined) return clock;
  const digits = /^\d*[1-9]/.exec(fraction)?.[0] ?? "";
  return `${clock}:${seconds.padStart(2, "0")}${digits ? `.${digits}` : ""}`;
}

function groupMathOperand(operand: XmlNode, token: XmlNode | undefined) {
  const [value] = token?.children ?? [];
  if (
    token?.children.length === 1 &&
    typeof value === "string" &&
    /^(?:[\p{L}\p{M}]+|\p{Nd}+(?:\.\p{Nd}+)?)$/u.test(value)
  )
    return [operand];
  if (hasOuterMathFence(operand)) return [operand];
  return ["(", operand, ")"];
}

// Keep prime marks inline, even when split across runs.
function isPrimeScript(node: XmlNode) {
  return text(node).every(
    (part) => isMathBoundary(part) || (typeof part === "string" && /^[\s′″‴⁗']*$/u.test(part)),
  );
}

// Only skip extra parentheses when one pair encloses the whole operand: (a)+(b) is not fenced.
// Round and square brackets nest as one family, so [0,1)∪(2,3] is two intervals, not one group.
function hasOuterMathFence(base: XmlNode) {
  let close: string | undefined;
  let opens = "";
  let closes = "";
  let depth = 0;
  for (const part of text(base)) {
    if (typeof part !== "string") continue;
    for (const char of part.trim()) {
      if (close === undefined) {
        const index = "([{|‖".indexOf(char);
        if (index === -1) return false;
        close = ")]}|‖"[index]!;
        [opens, closes] = index < 2 ? ["([", ")]"] : [char, close];
        depth = 1;
      } else if (!depth) return false;
      else if (closes.includes(char)) {
        if (!--depth && char !== close) return false;
      } else if (opens.includes(char)) depth++;
    }
  }
  return close !== undefined && depth === 0;
}

function formatPrime(node: XmlNode, script: XmlNode, grouped: (XmlNode | string)[]) {
  if (grouped.length === 1) return;
  node.mathExpression = true;
  node.children = [...grouped, script];
}

const EMPTY_MATHML_CELL = "[empty]";

// A nested table has its own separators. Only the surrounding text can require outer quotes.
function needsMathmlCellQuotes(cell: XmlNode, reserved: RegExp): boolean {
  let marker: string | undefined = EMPTY_MATHML_CELL;
  const visit = (part: XmlNode | string): boolean => {
    if (typeof part !== "string") {
      if (HIDDEN.has(part.name)) return false;
      if (part.mathmlTablePart === "mtable") {
        marker = undefined;
        return false;
      }
      return part.imageDescription !== undefined
        ? visit(part.imageDescription)
        : part.children.some(visit);
    }
    // The literal "[empty]" can span several tokens. Match it without joining the cell.
    if (marker !== undefined) {
      const token = part.trim();
      marker = marker.startsWith(token) ? marker.slice(token.length) : undefined;
    }
    return reserved.test(part);
  };
  return visit(cell) || marker === "";
}

// Escape the rendered parts so an outer quoted cell also doubles a nested cell's quotes.
function* quoteMathmlCell(parts: Iterable<TextPart>): Generator<TextPart, void> {
  const escape = (value: string) => value.slice(0, MAX_OUTPUT).replaceAll(/"+/g, "$&$&");
  yield '"';
  for (const part of parts) {
    if (typeof part === "string") yield escape(part);
    else if (typeof part === "object" && "imageDescription" in part)
      yield { imageDescription: escape(part.imageDescription) };
    else yield part;
  }
  yield '"';
}

// MathML tables also align equations and cases. Keep their original fences and stay inline.
function formatMathmlTable(node: XmlNode, ancestors: readonly XmlNode[]) {
  const isText = (child: XmlNode | string) => typeof child === "string" && child.trim() !== "";
  if (!node.hasText || node.children.some(isText)) return;
  // XHTML cells collapse whitespace and reserve tabs for the outer table's columns.
  const inCell = ancestors.some((parent) => parent.name === "td" || parent.name === "th");
  const separator = inCell ? ", " : "\t";
  const parts: XmlNode["children"] = [];
  for (const [i, row] of children(node).entries()) {
    if (row.mathmlTablePart !== "mtr" || row.children.some(isText)) return;
    if (i) parts.push("; ");
    for (const [j, cell] of children(row).entries()) {
      if (cell.mathmlTablePart !== "mtd") return;
      if (j) parts.push(separator);
      // A trailing tab alone would be trimmed at the end of the document.
      parts.push(cell.hasText ? cell : EMPTY_MATHML_CELL);
    }
  }
  const reserved = inCell ? /[,;"]/ : /[\t;"]/;
  for (const part of parts)
    if (typeof part !== "string" && needsMathmlCellQuotes(part, reserved))
      part.quotedMathmlCell = true;
  const nested = ancestors.some((ancestor) => ancestor.mathmlTablePart === "mtd");
  node.mathExpression = true;
  node.children = nested ? ["(", ...parts, ")"] : parts;
}

function mathmlToken(operand: XmlNode) {
  let token = operand;
  while (token.name === "mrow") {
    const [only, other] = children(token);
    if (!only || other || token.children.some((part) => typeof part === "string" && part.trim()))
      return;
    token = only;
  }
  return token;
}

function mathmlBoolean(value: string | undefined) {
  if (/^true$/i.test(value ?? "")) return true;
  if (/^false$/i.test(value ?? "")) return false;
}

function hasPositiveMathmlWidth(width: string | undefined) {
  const value = width?.trim() ?? "";
  if (/^(?:medium|(?:very){0,2}(?:thin|thick))mathspace$/.test(value)) return true;
  // Percentages and unitless multipliers are relative to the default width of zero.
  const length = /^\+?((?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)([a-z]+)$/i.exec(value);
  if (!length || Number(length[1]) === 0) return false;
  return /^(?:px|in|cm|mm|pt|pc|q|r?(?:em|ex|ch|cap|ic|lh)|(?:[sld]?v|cq)(?:[whib]|min|max))$/i.test(
    length[2]!,
  );
}

function isMathmlSpaceLike(node: XmlNode): boolean {
  if (node.hasText) return false;
  if (node.name === "mphantom") return !node.mathExpression;
  if (MATHML_ACCENT_WRAPPERS.has(node.name)) return children(node).every(isMathmlSpaceLike);
  return ["mspace", "mtext", "maligngroup", "malignmark"].includes(node.name);
}

// Unwrap only the mark. Grouping and limit detection must keep their original operands.
function mathmlAccentOperator(script: XmlNode) {
  let node = script;
  while (node.name !== "mo") {
    if (MATHML_SCRIPTS.has(node.name) || node.name === "mfrac") {
      // Formatting can replace the base with text or move it after prescripts.
      const base = node.mathmlScriptBase ?? children(node)[0];
      if (!base) return;
      node = base;
    } else {
      if (!MATHML_ACCENT_WRAPPERS.has(node.name)) return;
      const [only, other] = children(node).filter((child) => !isMathmlSpaceLike(child));
      if (!only || other || node.children.some((part) => typeof part === "string" && part.trim()))
        return;
      node = only;
    }
  }
  return node;
}

function isMathmlAccent(script: XmlNode, override: string | undefined) {
  const operator = mathmlAccentOperator(script);
  const explicit = mathmlBoolean(override) ?? mathmlBoolean(operator?.attrs.accent);
  if (explicit !== undefined) return explicit;
  const [value] = operator?.children ?? [];
  if (operator?.children.length !== 1 || typeof value !== "string") return false;
  // Preserve the existing prime notation, including primes that follow a lower limit.
  if (isPrimeScript(script)) return false;
  const symbol = value.trim();
  // Only these two have both an accent (postfix) and a non-accent (infix) entry.
  if (symbol === "^" || symbol === "_") {
    if (operator.attrs.form !== undefined) return operator.attrs.form === "postfix";
    // A lone operator in a script row is postfix. A direct script defaults to infix.
    return (
      script.name === "mrow" ||
      ((script.name === "mstyle" || script.name === "mpadded") && children(script).length > 1)
    );
  }
  return MATHML_ACCENTS.has(symbol);
}

function isMathmlOverline(script: XmlNode, override: string | undefined) {
  if (!isMathmlAccent(script, override)) return false;
  // Check the whole mark so a bar with its own subscript doesn't lose that subscript.
  const [mark, more] = text(script)
    .filter((part) => !isMathBoundary(part) && (typeof part !== "string" || part.trim() !== ""))
    .take(2)
    .toArray();
  return typeof mark === "string" && more === undefined && /^[¯‾ˉ\u0304\u0305]$/u.test(mark.trim());
}

function mathmlLimitOperator(base: XmlNode) {
  const token = mathmlToken(base);
  const [value] = token?.children ?? [];
  if (!token || token.children.length !== 1 || typeof value !== "string") return;
  const symbol = value.trim();
  // MathML Core operator dictionary groups H and J, plus named limits used by Pandoc.
  if (
    token.name === "mo" &&
    (mathmlBoolean(token.attrs.largeop) || /^[∏-∑∫-∳⋀-⋃⨀-⨞⫼⫿]$/u.test(symbol))
  )
    return symbol;
  if (
    (token.name === "mi" || token.name === "mo") &&
    /^(?:lim|limsup|liminf|min|max|inf|sup)$/u.test(symbol)
  )
    return symbol;
}

function mathmlDisplayStyle(ancestors: readonly XmlNode[]) {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const parent = ancestors[i]!;
    if (parent.mathmlStyle || parent.mathmlTablePart === "mtable") {
      const style = mathmlBoolean(parent.attrs.displaystyle);
      if (style !== undefined) return style;
      if (parent.name === "math") return parent.attrs.display === "block";
      if (parent.name === "mtable") return false;
    }
    if (parent.name === "mfrac" || parent.name === "mscarries") return false;
    if (
      (MATHML_SCRIPTS.has(parent.name) || parent.name === "mroot") &&
      parent.children.find((child) => typeof child !== "string") !== parent.children.at(-1)
    )
      return false;
  }
  return false;
}

function formatMathmlExpression(
  node: XmlNode,
  thickness: string | undefined,
  ancestors: readonly XmlNode[],
) {
  if (node.name === "mphantom") {
    // Phantom content occupies space. Keep a boundary so the digits on either side don't merge.
    node.mathExpression = node.children.length > 0;
    node.children = [];
    node.hasText = false;
    return;
  }
  if (node.children.some((child) => typeof child === "string" && child.trim())) return;
  const operands = children(node);
  // MathML treats all children of msqrt as a single row, even without an explicit mrow.
  if (node.name === "msqrt") {
    if (!operands.some(hasVisibleText)) return;
    node.mathExpression = true;
    node.children = ["sqrt(", ...operands, ")"];
    return;
  }

  const [left, right, upper] = operands;
  const paired = node.name === "msubsup" || node.name === "munderover";
  if (!left || !right || operands.length !== (paired ? 3 : 2) || !hasVisibleText(left)) return;
  let limitOperator: string | undefined;
  let rightAccent = false;
  let upperAccent = false;
  if (node.name === "munder" || node.name === "mover" || node.name === "munderover") {
    limitOperator = mathmlLimitOperator(left);
    if (!limitOperator) {
      // A trailing bar alone makes 0.1 overline(23) and 0.12 overline(3) both read as 0.123¯.
      if (node.name === "mover" && isMathmlOverline(right, node.attrs.accent)) {
        node.mathExpression = true;
        node.children = ["overline(", left, ")"];
      }
      return;
    }
    // Inline movable limits are scripts even if their marks would otherwise be accents.
    const base = mathmlToken(left);
    const movable =
      base?.name === "mo" &&
      (mathmlBoolean(base.attrs.movablelimits) ?? /^[∏-∑⋀-⋃⨀-⨊⨐-⨔⫼⫿]$/u.test(limitOperator));
    if (!movable || mathmlDisplayStyle(ancestors)) {
      rightAccent = isMathmlAccent(
        right,
        node.name === "mover" ? node.attrs.accent : node.attrs.accentunder,
      );
      upperAccent = !!upper && isMathmlAccent(upper, node.attrs.accent);
    }
  }
  // A phantom or accent on one side must not hide the limit on the other.
  const showRight = !rightAccent && hasVisibleText(right);
  const showUpper = upper && !upperAccent && hasVisibleText(upper);
  if (!showRight && !showUpper) return;
  if (node.name === "mroot") {
    node.mathExpression = true;
    node.children = ["root[", right, "](", left, ")"];
    return;
  }

  const fraction = node.name === "mfrac";
  const superscript = node.name === "msup" || node.name === "mover";
  if (fraction && /^[+-]?(?:0+(?:\.0+)?|\.0+)(?:[a-z]+|%)?$/i.test(thickness?.trim() ?? "")) {
    node.mathExpression = true;
    node.children = [left, ", ", right];
  } else {
    const group = (operand: XmlNode) => {
      let token: XmlNode | undefined = operand;
      while (token?.name === "mrow" && token.children.length === 1) token = children(token)[0];
      // In (x+1)^2 the base can be just the closing parenthesis.
      if ((!fraction && token?.name === "mo") || token?.mathmlFenced) return [operand];
      // Pandoc follows a function name with an invisible U+2061, as in \sin^2 x.
      const [name, apply, other] = children(operand);
      if (operand.name === "mrow" && name?.name === "mi" && apply?.name === "mo" && !other)
        if (apply.children.join("").trim() === "\u2061") token = name;
      return groupMathOperand(
        operand,
        token && ["mi", "mn", "mtext"].includes(token.name) ? token : undefined,
      );
    };
    if (superscript && isPrimeScript(right)) {
      if (!limitOperator) formatPrime(node, right, group(left));
      return;
    }
    node.mathExpression = true;
    const operator = fraction ? "/" : superscript ? "^" : "_";
    if (limitOperator) node.mathmlScriptBase = left;
    node.children = limitOperator ? [limitOperator] : group(left);
    // Keep the accent on the operator, before either limit.
    if (rightAccent) node.children.push(right);
    if (upperAccent && upper) node.children.push(upper);
    if (showRight) node.children.push(operator, ...group(right));
    if (showUpper) node.children.push(...(isPrimeScript(upper) ? [upper] : ["^", ...group(upper)]));
  }
}

// Scripts after mprescripts sit before the base, like Word's m:sPre: {}_6^14 C.
function formatMathmlMultiscripts(node: XmlNode) {
  if (node.children.some((child) => typeof child === "string" && child.trim())) return;
  const [base, ...rest] = children(node);
  const split = rest.findIndex((child) => child.name === "mprescripts");
  const [post, pre] = split < 0 ? [rest, []] : [rest.slice(0, split), rest.slice(split + 1)];
  if (!base || !hasVisibleText(base) || post.length % 2 || pre.length % 2) return;
  const scripts = (pairs: XmlNode[]) =>
    pairs.flatMap((script, index) =>
      !hasVisibleText(script)
        ? []
        : index % 2 && isPrimeScript(script)
          ? [script]
          : [index % 2 ? "^" : "_", ...groupMathOperand(script, mathmlToken(script))],
    );
  const [before, after] = [scripts(pre), scripts(post)];
  if (!before.length && !after.length) return;
  const token = mathmlToken(base);
  node.mathExpression = true;
  if (before.length) node.mathmlScriptBase = base;
  node.children = [
    ...(before.length ? ["{}", ...before, " "] : []),
    ...(token?.name === "mo" ? [base] : groupMathOperand(base, token)),
    ...after,
  ];
}

// MathML 3 fences default to parentheses and commas. The last separator repeats for later arguments.
function formatMathmlFence(node: XmlNode) {
  if (node.children.some((child) => typeof child === "string" && child.trim())) return;
  const fence = (value: string) => value.replace(/[\t\n\r ]+/g, " ").trim();
  const open = fence(node.attrs.open ?? "(");
  const close = fence(node.attrs.close ?? ")");
  const separators = [...(node.attrs.separators ?? ",").replace(/[\t\n\r ]/g, "")];
  const args = children(node);
  node.children = open ? [open] : [];
  for (const [index, argument] of args.entries()) {
    const separator = index ? separators[Math.min(index - 1, separators.length - 1)] : undefined;
    if (separator) node.children.push(separator);
    node.children.push(argument);
  }
  if (close) node.children.push(close);
  if (open || close) node.hasText = true;
  node.mathmlFenced = Boolean(open && close);
}

// Whether each level that sets text defaults, such as lvl1pPr, names the Symbol font.

function odfAttribute(
  attributes: Record<string, string>,
  localName: string,
  scope: readonly XmlNode[],
  namespace = ODF_TEXT_NS,
) {
  return Object.entries(attributes).find(
    ([name]) => name.endsWith(`:${localName}`) && namespaceOf(name, scope) === namespace,
  )?.[1];
}

// false is an explicit baseline position, which overrides a raised or lowered parent style.
type OdfScript = "superscript" | "subscript" | false;

interface OdfTextStyle {
  parent: string | undefined;
  hidden: boolean | undefined;
  script: OdfScript | undefined;
  symbol: boolean | undefined;
  resolved: Partial<Pick<OdfTextStyle, "hidden" | "script" | "symbol">>;
}

// ODF 1.3 Part 3 §19.510: parent-style-name names a common style, never an automatic one.
interface OdfStyleFamily {
  common: Map<string, OdfTextStyle>;
  automatic: Map<string, OdfTextStyle>;
}
// fonts maps a style:font-face name such as "Symbol1" to its svg:font-family.
// taskBullets maps a list style's name to its ☐, ☑ and ☒ bullets by level.
type OdfTextStyles = Record<"text" | "paragraph", OdfStyleFamily> & {
  fonts: Map<string, string>;
  taskBullets: Map<string, Map<string, string>>;
};

function odfTextProperty<K extends "hidden" | "script" | "symbol">(
  styles: OdfStyleFamily,
  name: string | undefined,
  property: K,
) {
  if (name === undefined) return;
  let style = styles.automatic.get(name) ?? styles.common.get(name);
  if (!style || property in style.resolved) return style?.resolved[property];
  const visited = new Set<OdfTextStyle>();
  let value: OdfTextStyle[K] | undefined;
  while (style && !visited.has(style)) {
    if (property in style.resolved) {
      value = style.resolved[property];
      break;
    }
    visited.add(style);
    value = style[property];
    if (value !== undefined) break;
    style = style.parent === undefined ? undefined : styles.common.get(style.parent);
  }
  for (const visitedStyle of visited) visitedStyle.resolved[property] = value;
  return value;
}

function isHiddenOdfField(attributes: Record<string, string>, scope: readonly XmlNode[]) {
  return XML_SCHEMA_TRUE.test(odfAttribute(attributes, "is-hidden", scope) ?? "");
}

function isHiddenOdfSection(
  tagName: string,
  attributes: Record<string, string>,
  scope: readonly XmlNode[],
) {
  return (
    namespaceOf(tagName, scope) === ODF_TEXT_NS &&
    Object.entries(attributes).some(
      ([name, value]) =>
        name.endsWith(":display") &&
        /^[\t\n\r ]*none[\t\n\r ]*$/u.test(value) &&
        namespaceOf(name, scope) === ODF_TEXT_NS,
    )
  );
}

function isXhtmlElement(
  tagName: string,
  scope: readonly XmlNode[],
  rootTagName: string | undefined,
) {
  const namespace = namespaceOf(tagName, scope);
  return (
    namespace === "http://www.w3.org/1999/xhtml" ||
    (namespace === undefined && !tagName.includes(":") && rootTagName === "html")
  );
}

function hasImportantDisplayNone(style: string): boolean {
  // Stylesheet rules can override non-important inline display.
  if (!style || style.includes("\\") || !/display/i.test(style) || !/important/i.test(style))
    return false;
  let badString = false;
  const declarations = style.replaceAll(
    /(?<![#@\w\u{80}-\u{10FFFF}-])url\((?![\t\n\f\r ]*["'])[^)]*(?:\)|$)|\/\*[\s\S]*?(?:\*\/|$)|"[^"]*(?:"|$)|'[^']*(?:'|$)/giu,
    (token) => {
      if (token.startsWith("/")) return " ";
      // Unquoted URLs keep comment and bracket characters as content.
      if (/^url/i.test(token)) {
        if (!/^url\([\t\n\f\r ]*(?:[^\s"'()]+[\t\n\f\r ]*)?\)$/i.test(token)) badString = true;
        return "url()";
      }
      // CSS ends a string at a newline, so later declarations can still apply.
      if (/[\n\r\f]/.test(token)) badString = true;
      return '""';
    },
  );
  if (badString) return false;
  // Semicolons in blocks are part of a declaration's value, so split only at depth zero.
  const closers: string[] = [];
  const parts: string[] = [];
  let start = 0;
  for (let index = 0; index < declarations.length; index++) {
    const char = declarations[index];
    if (char === "(") closers.push(")");
    else if (char === "[") closers.push("]");
    else if (char === "{") closers.push("}");
    else if (char === ")" || char === "]" || char === "}") {
      if (closers.pop() !== char) return false;
    } else if (char === ";" && closers.length === 0) {
      parts.push(declarations.slice(start, index));
      start = index + 1;
    }
  }
  if (closers.length > 0) return false;
  parts.push(declarations.slice(start));
  let hidden = false;
  for (const declaration of parts) {
    const match =
      /^[\t\n\f\r ]*(display|all)[\t\n\f\r ]*:([^!]+)![\t\n\f\r ]*important[\t\n\f\r ]*$/i.exec(
        declaration,
      );
    if (!match) continue;
    const [, property, value] = match;
    if (!value?.trim()) continue;
    hidden = property?.toLowerCase() === "display" && /^[\t\n\f\r ]*none[\t\n\f\r ]*$/i.test(value);
  }
  return hidden;
}

const PARTIAL_DROPPED = new Set(["p", "h", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "table-row"]);

function xml(
  source: string,
  extension: string,
  odfTextStyles?: OdfTextStyles,
  odfHiddenLayers?: Set<string>,
  partial = false,
  linkedPart?: (reference: string) => XmlNode | undefined,
): XmlNode {
  const odf = [".odt", ".ods", ".odp"].includes(extension);
  const root: XmlNode = { name: "root", attrs: {}, children: [] };
  const stack = [root];
  const epubBranches = extension === ".epub" ? new WeakMap<XmlNode, XmlNode>() : undefined;
  const odtControls = new Map<string, string>();
  const odtListOptions = new WeakMap<XmlNode, string>();
  // Every control repeats its field's text, so the copies share one budget before output limits apply.
  let odtControlChars = 0;
  let rootTagName: string | undefined;
  let nodes = 0;
  const openTags: SaxesTagPlain[] = [];
  const nodeLimit = new Truncation("XML node limit");
  const parser = new SaxesParser();
  if (extension === ".epub") Object.assign(parser.ENTITIES, characterEntities);
  parser.on("opentag", (tag) => {
    if (stack.length > 128) throw new Truncation("XML structure limit");
    if (++nodes > 200_000) throw nodeLimit;
    openTags.push(tag);
    rootTagName ??= tag.name;
    const name = tag.name.split(":").at(-1)!;
    const node: XmlNode = {
      name,
      attrs: Object.fromEntries(
        Object.entries(tag.attributes).flatMap(([key, value]) => {
          const local = key.split(":").at(-1)!;
          // Foreign attributes must not shadow table spans, MathML flags or namespaces.
          return (extension === ".epub" &&
            (local === "colspan" ||
              local === "rowspan" ||
              local === "xmlns" ||
              local === "accent" ||
              local === "accentunder" ||
              local === "form" ||
              local === "display" ||
              local === "displaystyle" ||
              local === "movablelimits" ||
              local === "largeop")) ||
            (odf && local === "xmlns")
            ? [[key, String(value)]]
            : [
                [key, String(value)],
                [local, String(value)],
              ];
        }),
      ),
      children: [],
    };
    if (extension === ".epub" && node.name === "table") node.epubTable = true;
    if (odf && node.name === "s") node.spaceCount = repeatCount(node.attrs.c, 0);
    const parent = stack.at(-1)!;
    parent.children.push(node);
    stack.push(node);
    // Keep adjacent numbers distinct without inserting whitespace around operators.
    if (extension === ".epub" && name === "mspace" && namespaceOf(tag.name, stack) === MATHML_NS)
      node.mathExpression = hasPositiveMathmlWidth(tag.attributes.width);
    if (
      extension === ".epub" &&
      MATHML_ACCENT_NODES.has(name) &&
      namespaceOf(tag.name, stack) === MATHML_NS
    ) {
      // Resolve defaults before the formatter unwraps the operator. Nested styles override only the attributes they set.
      const style = stack.findLast((ancestor) => ancestor.mathmlStyle);
      if (style) {
        for (const key of ["accent", "accentunder", "form", "movablelimits"]) {
          const value = style.attrs[key];
          if (value !== undefined) node.attrs[key] ??= value;
        }
      }
      if (name === "math" || name === "mstyle") node.mathmlStyle = true;
    }
    if (extension === ".odt" && name === "table" && namespaceOf(tag.name, stack) === ODF_TABLE_NS)
      node.odtTable = true;
    if (extension === ".odp" && name === "page")
      node.odfSlideName = odfAttribute(tag.attributes, "name", stack, ODF_DRAW_NS)?.trim() ?? "";
    if (odfTextStyles) {
      if (parent.odfSpanHidden) node.odfSpanHidden = true;
      // A raised or lowered span covers its links and nested spans, but not paragraphs in notes it holds.
      if (parent.odfScript && node.name !== "p" && node.name !== "h")
        node.odfScript = parent.odfScript;
      if (parent.odfSymbol && node.name !== "p" && node.name !== "h") node.odfSymbol = true;
      const textFamily = node.name === "span" || node.name === "ruby-text";
      const styles = odfTextStyles[textFamily ? "text" : "paragraph"];
      if (
        (textFamily || node.name === "p" || node.name === "h") &&
        styles.common.size + styles.automatic.size > 0 &&
        namespaceOf(tag.name, stack) === ODF_TEXT_NS
      ) {
        const style = odfAttribute(tag.attributes, "style-name", stack);
        if (node.name !== "ruby-text") {
          const hidden = odfTextProperty(styles, style, "hidden");
          if (hidden !== undefined) node.odfSpanHidden = hidden;
        }
        const script = node.name === "span" ? odfTextProperty(styles, style, "script") : undefined;
        if (script !== undefined) node.odfScript = script;
        // A ruby reading names its own text style, so it can leave a Symbol span's font.
        const symbol = odfTextProperty(styles, style, "symbol");
        if (symbol !== undefined) node.odfSymbol = symbol;
      }
      if (
        node.name === "font-face" &&
        parent.name === "font-face-decls" &&
        namespaceOf(tag.name, stack) === ODF_STYLE_NS
      ) {
        const name = odfAttribute(tag.attributes, "name", stack, ODF_STYLE_NS)?.trim();
        const family = odfAttribute(tag.attributes, "font-family", stack, ODF_SVG_NS)?.trim();
        if (name && family) odfTextStyles.fonts.set(name, family);
      }
      if (
        node.name === "text-properties" &&
        parent.name === "style" &&
        namespaceOf(tag.name, stack) === ODF_STYLE_NS
      ) {
        const position = odfAttribute(tag.attributes, "text-position", stack, ODF_STYLE_NS)
          ?.trim()
          .split(/\s+/, 1)[0];
        if (position) {
          const offset = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)%$/.test(position)
            ? Number.parseFloat(position)
            : 0;
          parent.odfScript =
            position === "super" || offset > 0
              ? "superscript"
              : position === "sub" || offset < 0
                ? "subscript"
                : false;
        }
        // Writer keeps characters it shows in the Symbol font as U+F020 to U+F0FF, as Word does.
        const face = odfAttribute(tag.attributes, "font-name", stack, ODF_STYLE_NS)?.trim();
        const font =
          face === undefined
            ? odfAttribute(tag.attributes, "font-family", stack, ODF_FO_NS)?.trim()
            : (odfTextStyles.fonts.get(face) ?? face);
        if (font) parent.odfSymbol = /^(['"]?)symbol\1$/i.test(font);
        const display = odfAttribute(tag.attributes, "display", stack)?.trim();
        if (display === "none" || display === "true") parent.odfStyleHidden = display === "none";
      }
      if (node.name === "list-item" && odfTextStyles.taskBullets.size > 0) {
        // List levels restart in text boxes, table cells and notes.
        const start = stack.findLastIndex(({ name }) => !/^list(?:-item|-header)?$/.test(name)) + 1;
        const lists = stack.slice(start).filter(({ name }) => name === "list");
        const style =
          node.attrs["style-override"] ??
          lists.findLast((list) => list.attrs["style-name"])?.attrs["style-name"];
        const bullet = odfTextStyles.taskBullets.get(style ?? "")?.get(String(lists.length));
        if (bullet) node.odfTaskBullet = bullet;
      }
    }
    if (
      odfHiddenLayers &&
      node.name === "layer" &&
      namespaceOf(tag.name, stack) === ODF_DRAW_NS &&
      ODF_OFF_SCREEN_DISPLAY.test(odfAttribute(tag.attributes, "display", stack, ODF_DRAW_NS) ?? "")
    ) {
      const layer = odfAttribute(tag.attributes, "name", stack, ODF_DRAW_NS);
      if (layer) odfHiddenLayers.add(layer);
    }
    if (odf && node.name === "text-box" && namespaceOf(tag.name, stack) === ODF_DRAW_NS)
      node.odfInlineParagraphs = true;
    const anchor =
      odf && namespaceOf(tag.name, stack) === ODF_DRAW_NS
        ? odfAttribute(tag.attributes, "anchor-type", stack)?.trim()
        : undefined;
    // Only a character-anchored drawing sits in the line; other anchors float beside the text.
    if (anchor === "as-char") node.odfInlineParagraphs = true;
    else if (anchor) node.odfFloating = true;
    if (
      extension === ".odt" &&
      node.name === "hidden-paragraph" &&
      namespaceOf(tag.name, stack) === ODF_TEXT_NS
    ) {
      const paragraph = stack.findLast(
        (ancestor) => ancestor.name === "p" || ancestor.name === "h",
      );
      // A visible field keeps the paragraph visible even if another field hides it.
      if (paragraph && paragraph.odfParagraphHidden !== false) {
        paragraph.odfParagraphHidden = isHiddenOdfField(tag.attributes, stack);
      }
    }
    if (
      extension === ".epub" &&
      (node.name === "semantics" ||
        node.name === "mtable" ||
        node.name === "mtr" ||
        node.name === "mtd") &&
      namespaceOf(tag.name, stack) === MATHML_NS
    ) {
      if (node.name === "semantics") node.mathmlFirstChildSeen = false;
      else node.mathmlTablePart = node.name;
    }
    if (extension === ".epub" && node.name === "svg" && namespaceOf(tag.name, stack) === SVG_NS)
      node.epubSvg = true;
    if (
      extension === ".epub" &&
      ["nav", "main", "details", "summary", "center"].includes(node.name) &&
      isXhtmlElement(tag.name, stack, rootTagName)
    )
      node.epubBlock = true;
    if (
      extension === ".epub" &&
      (node.name === "sup" || node.name === "sub" || parent.epubScript) &&
      isXhtmlElement(tag.name, stack, rootTagName)
    )
      node.epubScript =
        node.name === "sup" ? "superscript" : node.name === "sub" ? "subscript" : parent.epubScript;
  });
  const closeTag = (tag: SaxesTagPlain) => {
    openTags.pop();
    const node = stack.pop()!;
    const parent = stack.at(-1)!;
    if (epubBranches && ["switch", "case", "default"].includes(node.name)) {
      if (namespaceOf(tag.name, [...stack, node]) === EPUB_OPS_NS) {
        if (node.name === "switch") {
          const branch = epubBranches.get(node);
          const visible = branch && node.children.includes(branch) ? branch : undefined;
          node.children = visible?.children ?? [];
          node.hasText = visible?.hasText === true;
        } else if (parent.name === "switch" && epubBranches.get(parent)?.name !== "case") {
          const required = tag.attributes["required-namespace"]?.trim();
          const supported = required === MATHML_NS || required === SVG_NS;
          if (node.name === "default" && !epubBranches.has(parent)) epubBranches.set(parent, node);
          if (node.name === "case" && supported && !tag.attributes["required-modules"]?.trim())
            epubBranches.set(parent, node);
        }
      }
    }
    if (
      odfTextStyles &&
      node.name === "style" &&
      (parent.name === "styles" || parent.name === "automatic-styles")
    ) {
      const scope = [...stack, node];
      const family = odfAttribute(tag.attributes, "family", scope, ODF_STYLE_NS);
      if (
        namespaceOf(tag.name, scope) === ODF_STYLE_NS &&
        (family === "text" || family === "paragraph")
      ) {
        const name = odfAttribute(tag.attributes, "name", scope, ODF_STYLE_NS);
        if (name !== undefined) {
          odfTextStyles[family][parent.name === "styles" ? "common" : "automatic"].set(name, {
            parent: odfAttribute(tag.attributes, "parent-style-name", scope, ODF_STYLE_NS),
            hidden: node.odfStyleHidden,
            script: node.odfScript,
            symbol: node.odfSymbol,
            resolved: {},
          });
        }
      }
    }
    // Automatic styles in styles.xml serve only headers and footers, never the body.
    if (
      odfTextStyles &&
      extension === ".odt" &&
      node.name === "list-style" &&
      node.attrs.name &&
      (parent.name === "styles" || !rootTagName?.endsWith("document-styles"))
    ) {
      // Writer keeps a Word task list's ☐ or ☒ in the list style's bullet, outside the item text.
      const bullets = new Map<string, string>();
      for (const { attrs } of children(node)) {
        const bullet = attrs["bullet-char"];
        if (attrs.level && bullet && /^[☐☑☒]$/u.test(bullet)) bullets.set(attrs.level, bullet);
      }
      odfTextStyles.taskBullets.set(node.attrs.name, bullets);
    }
    const isOdfHiddenText =
      extension === ".odt" &&
      node.name === "hidden-text" &&
      namespaceOf(tag.name, [...stack, node]) === ODF_TEXT_NS;
    // MathML Core displays only the first element child of semantics by default.
    const isMathmlAlternative = parent.mathmlFirstChildSeen === true;
    if (parent.mathmlFirstChildSeen === false) parent.mathmlFirstChildSeen = true;
    if (
      extension === ".odp" &&
      node.name === "page-name" &&
      node.children.join("") === "<slide-name>"
    ) {
      const namespace = namespaceOf(tag.name, [...stack, node]);
      node.odfSlideNameField = namespace === ODF_TEXT_NS || namespace === ODF_LOEXT_NS;
    }
    let taskBullet: string | undefined;
    if (odf && (node.name === "p" || node.name === "h")) {
      collapseOdfWhitespace(node);
      taskBullet = parent.odfTaskBullet;
      if (taskBullet) parent.odfTaskBullet = undefined;
    }
    const epubRoot = extension === ".epub" ? (stack[1] ?? node).name : undefined;
    // Hidden spans may contain a nested style that explicitly makes its text visible.
    if (
      (node.odfSpanHidden && node.children.length === 0) ||
      (node.odfParagraphHidden && namespaceOf(tag.name, [...stack, node]) === ODF_TEXT_NS) ||
      isMathmlAlternative ||
      (extension === ".epub" &&
        node.name === "template" &&
        isXhtmlElement(tag.name, [...stack, node], rootTagName)) ||
      (extension === ".epub" &&
        node.name === "metadata" &&
        namespaceOf(tag.name, [...stack, node]) === SVG_NS) ||
      (epubRoot === "html" &&
        Object.hasOwn(tag.attributes, "hidden") &&
        !/^until-found$/i.test(String(tag.attributes.hidden))) ||
      ((epubRoot === "html" || epubRoot === "svg") &&
        hasImportantDisplayNone(tag.attributes.style ?? "")) ||
      (odf && node.name === "annotation" && parent.name !== "semantics") ||
      // LibreOffice saves objects hidden on screen, such as hidden PowerPoint objects, this way.
      (odf &&
        ODF_OFF_SCREEN_DISPLAY.test(
          odfAttribute(tag.attributes, "display", [...stack, node], ODF_DRAW_OOO_NS) ?? "",
        )) ||
      odfHiddenLayers?.has(
        odfAttribute(tag.attributes, "layer", [...stack, node], ODF_DRAW_NS) ?? "",
      ) ||
      (isOdfHiddenText && isHiddenOdfField(tag.attributes, [...stack, node])) ||
      (extension === ".odt" &&
        node.name === "section" &&
        isHiddenOdfSection(tag.name, tag.attributes, [...stack, node])) ||
      (extension === ".odp" &&
        (node.name === "page-thumbnail" ||
          (node.name === "frame" &&
            namespaceOf(tag.name, [...stack, node]) === ODF_DRAW_NS &&
            ODP_NOTES_PLACEHOLDERS.has(
              odfAttribute(tag.attributes, "class", [...stack, node], ODF_PRESENTATION_NS) ?? "",
            ))) &&
        stack.some((ancestor) => ancestor.name === "notes")) ||
      // Drawings anchored in a cell, even inline in its text, are not cell data.
      (extension === ".ods" &&
        stack.some((ancestor) => ancestor.name === "table-cell") &&
        namespaceOf(tag.name, [...stack, node]) === ODF_DRAW_NS)
    ) {
      parent.children.pop();
      return;
    }
    if (taskBullet && hasVisibleText(node)) node.children.unshift(`${taskBullet} `);
    if (
      extension === ".odt" &&
      node.name === "note" &&
      namespaceOf(tag.name, [...stack, node]) === ODF_TEXT_NS
    ) {
      const parts = children(node);
      const citation = parts.find((child) => child.name === "note-citation");
      const body = parts.find((child) => child.name === "note-body");
      if (citation?.hasText && body?.hasText) {
        body.odfInlineParagraphs = true;
        node.children = ["[", citation, ": ", body, "]"];
      }
    }
    if (isOdfHiddenText && !node.odfSpanHidden) {
      // ODF stores the visible field value in text:string-value when present.
      const value = odfAttribute(tag.attributes, "string-value", [...stack, node]);
      if (value !== undefined) {
        node.children = [value];
        node.hasText = value.trim() !== "";
      }
    }
    if (odf && node.name === "ruby" && namespaceOf(tag.name, [...stack, node]) === ODF_TEXT_NS) {
      const base = children(node).find((child) => child.name === "ruby-base");
      const reading = children(node).find((child) => child.name === "ruby-text");
      if (base?.hasText && reading?.hasText) node.children = [base, "(", reading, ")"];
    }
    if (
      extension === ".epub" &&
      node.name === "text" &&
      namespaceOf(tag.name, [...stack, node]) === SVG_NS
    )
      node.epubSvgText = true;
    if (node.epubSvg && !stack.some((ancestor) => ancestor.epubSvg)) {
      // Walk the illustration once so nested SVGs share its label order.
      let hasPrevious = false;
      for (const label of all(node, "text", [...HIDDEN, "defs"])) {
        if (!label.epubSvgText || !label.hasText) continue;
        if (hasPrevious) label.epubSvgLabelBreak = true;
        hasPrevious = true;
      }
    }
    if (
      extension === ".epub" &&
      node.name === "a" &&
      isXhtmlElement(tag.name, [...stack, node], rootTagName) &&
      (odfAttribute(tag.attributes, "type", [...stack, node], EPUB_OPS_NS)
        ?.split(/\s+/u)
        .includes("noteref") ||
        tag.attributes.role?.split(/\s+/u).includes("doc-noteref"))
    ) {
      let label = "";
      for (const part of text(node)) {
        if (typeof part !== "string" || !/^[\s\p{Nd}]*$/u.test(part)) {
          label = "";
          break;
        }
        label += part;
      }
      if (label.trim()) node.children = ["[", label.trim(), "]"];
    }
    if (extension === ".epub" && node.name === "ruby" && stack[1]?.name === "html")
      separateRubyReadings(node);
    // CDATA can split a decimal such as .5 within a single number token.
    if (
      extension === ".epub" &&
      node.name === "mn" &&
      node.children.length > 1 &&
      node.children.every((part) => typeof part === "string") &&
      namespaceOf(tag.name, [...stack, node]) === MATHML_NS
    )
      node.children = [node.children.join("")];
    if (
      extension === ".epub" &&
      MATHML_EXPRESSIONS.has(node.name) &&
      namespaceOf(tag.name, [...stack, node]) === MATHML_NS
    )
      formatMathmlExpression(node, tag.attributes.linethickness, stack);
    if (
      extension === ".epub" &&
      node.name === "mmultiscripts" &&
      namespaceOf(tag.name, [...stack, node]) === MATHML_NS
    )
      formatMathmlMultiscripts(node);
    if (node.mathmlTablePart === "mtable") formatMathmlTable(node, stack);
    if (
      extension === ".epub" &&
      node.name === "mfenced" &&
      namespaceOf(tag.name, [...stack, node]) === MATHML_NS
    )
      formatMathmlFence(node);
    const alt = tag.attributes.alt;
    if (
      extension === ".epub" &&
      node.name === "img" &&
      stack[1]?.name === "html" &&
      alt?.trim() &&
      !INLINE_HIDDEN_STYLE.test(String(tag.attributes.style ?? ""))
    ) {
      node.imageDescription = alt;
      node.hasText = true;
    }
    // A task list checkbox, as Pandoc writes one, shows whether the item is done.
    if (
      extension === ".epub" &&
      node.name === "input" &&
      stack[1]?.name === "html" &&
      String(tag.attributes.type ?? "").toLowerCase() === "checkbox" &&
      !INLINE_HIDDEN_STYLE.test(String(tag.attributes.style ?? ""))
    ) {
      node.children = [tag.attributes.checked === undefined ? "☐ " : "☒ "];
      node.hasText = true;
    }
    // Writer and Impress draw a form check box or radio button with its label; the draw:control names it by id.
    if (
      (extension === ".odt" || extension === ".odp") &&
      (node.name === "checkbox" || node.name === "radio") &&
      node.attrs.id &&
      namespaceOf(tag.name, [...stack, node]) === ODF_FORM_NS
    ) {
      const mark =
        node.name === "checkbox"
          ? node.attrs["current-state"] === "checked"
            ? "☒"
            : "☐"
          : XML_SCHEMA_TRUE.test(node.attrs["current-selected"] ?? "")
            ? "◉"
            : "○";
      odtControls.set(node.attrs.id, `${mark} ${node.attrs.label ?? ""}`.trimEnd());
    }
    // A list box shows its selected options, a fixed label its text, and a value field its current value; a cleared field shows nothing.
    if (
      (extension === ".odt" || extension === ".odp") &&
      (node.name === "option" ||
        node.name === "listbox" ||
        node.name === "combobox" ||
        node.name === "text" ||
        node.name === "textarea" ||
        node.name === "formatted-text" ||
        node.name === "date" ||
        node.name === "time" ||
        node.name === "number" ||
        node.name === "fixed-text") &&
      namespaceOf(tag.name, [...stack, node]) === ODF_FORM_NS
    ) {
      if (node.name === "option" && parent.name === "listbox") {
        const label = XML_SCHEMA_TRUE.test(node.attrs["current-selected"] ?? "")
          ? node.attrs.label?.trim()
          : undefined;
        const prev = odtListOptions.get(parent);
        if (label && (prev ? prev.length + label.length + 2 : label.length) <= MAX_OUTPUT)
          odtListOptions.set(parent, prev ? `${prev}, ${label}` : label);
      } else if (node.name !== "option" && node.attrs.id) {
        const choice =
          node.name === "listbox"
            ? odtListOptions.get(node)
            : node.name === "fixed-text"
              ? node.attrs.label?.trim()
              : node.attrs["current-value"]?.trim();
        // Writer saves a cleared date field as the zero date.
        if (choice && !(node.name === "date" && choice === "0000-00-00"))
          odtControls.set(node.attrs.id, node.name === "time" ? formatOdfFormTime(choice) : choice);
      }
    }
    const control = node.name === "control" && odtControls.get(node.attrs.control ?? "");
    if (
      control &&
      odtControlChars + control.length <= MAX_OUTPUT &&
      namespaceOf(tag.name, [...stack, node]) === ODF_DRAW_NS
    ) {
      odtControlChars += control.length;
      // An Impress control is a slide shape of its own, so it reads like a text box's paragraph.
      node.children.unshift(
        extension === ".odp"
          ? { name: "p", attrs: {}, children: [control], hasText: true }
          : ` ${control} `,
      );
      node.odfControl = true;
      node.hasText = true;
    }
    if (odf && node.name !== "page" && namespaceOf(tag.name, [...stack, node]) === ODF_DRAW_NS) {
      // A drawing object's SVG title and description, such as an image frame's or a shape's, are its
      // alternative text. They stand in only for themselves, so text in the object still reads as text.
      const labels = children(node).filter(
        (child) => child.name === "title" || child.name === "desc",
      );
      const description = labels
        .map((child) => child.children.filter((part) => typeof part === "string").join(""))
        // A picture's file name is not its description, such as PowerPoint's descr kept by Impress.
        .filter((label) => !IMAGE_FILE.test(label.trim()))
        .join(" ")
        .replaceAll(/\s+/g, " ")
        .trim();
      if (labels.length) {
        const altText: XmlNode = {
          name: "desc",
          attrs: {},
          children: [],
          imageDescription: description,
          hasText: true,
        };
        node.children = node.children.flatMap((child) =>
          typeof child === "string" || !labels.includes(child)
            ? [child]
            : child === labels[0] && description
              ? [altText]
              : [],
        );
      }
    }
    if (
      linkedPart &&
      node.name === "object" &&
      node.attrs.href &&
      namespaceOf(tag.name, [...stack, node]) === ODF_DRAW_NS
    ) {
      // Resolved here so notes and paragraphs around the formula see it as text.
      const math = linkedPart(node.attrs.href);
      if (math) {
        // An Impress formula is a shape of its own, not part of a paragraph, so it ends its line.
        node.children = extension === ".odp" ? [math, "\n"] : [math];
        node.hasText = true;
      }
    }
    if (node.hasText && !HIDDEN.has(node.name)) parent.hasText = true;
  };
  const appendText = (value: string) => {
    const node = stack.at(-1)!;
    if (node.odfSpanHidden) return;
    // Keep raised and lowered numbers distinct from adjacent digits without interpreting them as powers.
    // A sign can arrive in its own callback (separate span or CDATA), so it converts alone too.
    const script = node.odfScript || node.epubScript;
    if (node.odfSymbol) value = symbolText(value);
    if (script) value = scriptText(value, script);
    node.children.push(value);
    if (value.trim() !== "") node.hasText = true;
  };
  parser.on("closetag", closeTag);
  parser.on("text", appendText);
  parser.on("cdata", appendText);
  try {
    parser.write(source).close();
  } catch (error) {
    if (error !== nodeLimit || !partial) throw error;
    // Keep the text read before the limit. An open paragraph, table row or shared string is
    // dropped, not closed: it is incomplete, and a later child (such as an ODF hidden-paragraph
    // field) could still have hidden it.
    const cut = stack.findIndex((node) => PARTIAL_DROPPED.has(node.name));
    if (cut > 0) {
      stack[cut - 1]!.children.pop();
      stack.length = cut;
      openTags.length = cut - 1;
    }
    while (openTags.length) closeTag(openTags.at(-1)!);
    root.truncated = true;
  }
  return root;
}

const children = (node: XmlNode | undefined) =>
  node?.children.filter((child): child is XmlNode => typeof child !== "string") ?? [];

function scriptText(value: string, script: "superscript" | "subscript") {
  return scriptNumber(script === "subscript" ? "sub" : "sup", value) ?? value;
}

function* all(
  node: XmlNode,
  name: string | readonly string[],
  skip: readonly string[] = [],
): Generator<XmlNode, void> {
  for (const child of children(node)) {
    if (typeof name === "string" ? child.name === name : name.includes(child.name)) yield child;
    else if (!skip.includes(child.name)) yield* all(child, name, skip);
  }
}
function* text(node: XmlNode): Generator<TextPart, void> {
  if (HIDDEN.has(node.name)) return;
  if (node.epubSvgLabelBreak) yield THEMATIC_BREAK;
  if (node.mathExpression && node.name === "mspace") {
    yield MATHML_SPACE;
    return;
  }
  if (node.mathExpression) yield MATH_EXPRESSION_BOUNDARY;
  if (node.imageDescription !== undefined) {
    yield { imageDescription: node.imageDescription };
    return;
  }
  // Floating ODF drawings hold their own paragraphs inside the anchoring one.
  if (node.odfFloating) yield* paragraphs(node);
  else if (node.odtTable) yield* table(node);
  else if (node.odfInlineParagraphs) {
    // ODF boxes and notes can sit inline, so only add breaks between their own paragraphs.
    let seenParagraph = false;
    for (const child of node.children) {
      if (typeof child === "string") {
        yield child;
        continue;
      }
      if (child.odtTable) {
        // A table without rows or a caption emits nothing, so it ends no line.
        for (const part of table(child)) {
          seenParagraph = false;
          yield part;
        }
        continue;
      }
      if (child.name === "p" || child.name === "h") {
        if (seenParagraph) yield "\n";
        seenParagraph = true;
      }
      yield* text(child);
    }
  } else if (node.name === "tab") yield "\t";
  else if (["br", "line-break"].includes(node.name)) yield "\n";
  else if (node.spaceCount !== undefined) {
    yield " ".repeat(Math.min(MAX_OUTPUT, node.spaceCount));
    if (node.spaceCount > MAX_OUTPUT) throw new Truncation("Space repeat limit");
  } else
    for (const child of node.children) {
      if (typeof child === "string") yield child;
      else if (child.quotedMathmlCell) yield* quoteMathmlCell(text(child));
      else yield* text(child);
    }
  if (node.mathExpression) yield MATH_EXPRESSION_BOUNDARY;
}

function isMathBoundary(part: TextPart) {
  return part === MATH_EXPRESSION_BOUNDARY || part === MATHML_SPACE;
}

function* separateMathExpressions(parts: Iterable<TextPart>): Generator<TextPart> {
  let previous = "";
  let boundary: typeof MATH_EXPRESSION_BOUNDARY | typeof MATHML_SPACE | undefined;
  for (const part of parts) {
    if (isMathBoundary(part)) {
      if (boundary !== MATHML_SPACE) boundary = part;
      continue;
    }
    if (part === "") continue;
    const current = typeof part === "string" ? part : "";
    // Without a space, 2 followed by 1/2 becomes 21/2, and 1/x followed by y becomes 1/xy.
    if (
      boundary &&
      (/(?:\p{L}|\p{M}|\p{Nd}|\))$/u.test(previous.slice(-2)) ||
        (boundary === MATHML_SPACE && /\p{Nd}\.$/u.test(previous.slice(-3)))) &&
      (/^[\p{L}\p{Nd}(]/u.test(current) ||
        (boundary === MATHML_SPACE && /^\.\p{Nd}/u.test(current)))
    )
      yield " ";
    yield part;
    // Pandoc can write a trailing decimal point in its own mi after the digits.
    previous = current === "." ? previous.slice(-2) + current : current;
    boundary = undefined;
  }
}

// A sheet name is a heading, not another row of tab-separated cell data.
function singleLineSheetName(name: string): string {
  return name.replaceAll(/[\t\r\n]+/g, " ");
}

function hasVisibleText(node: XmlNode): boolean {
  const visible = /[^\s\p{Cc}\p{Default_Ignorable_Code_Point}]/u;
  return text(node).some((part) => {
    if (typeof part === "string") return visible.test(part);
    return (
      typeof part === "object" && "imageDescription" in part && visible.test(part.imageDescription)
    );
  });
}

function* paragraphs(node: XmlNode): Generator<TextPart, void> {
  if (HIDDEN.has(node.name)) return;
  if (node.imageDescription !== undefined || node.mathExpression || node.epubSvgLabelBreak) {
    yield* text(node);
    return;
  }
  for (const child of node.children) {
    if (typeof child === "string") yield child;
    else if (["br", "line-break"].includes(child.name)) yield "\n";
    else if (child.name === "hr") yield THEMATIC_BREAK;
    else if (child.name === "table") yield* table(child);
    else if (child.name === "pre" && child.hasText) {
      yield PRE_START;
      yield* text(child);
      yield PRE_END;
    } else if (["p", "h"].includes(child.name) || /^h[1-6]$/.test(child.name)) {
      yield THEMATIC_BREAK;
      const xhtmlHeading = /^h[1-6]$/.test(child.name);
      const level =
        child.name === "h"
          ? Math.max(1, Number(child.attrs["outline-level"]) || 1)
          : xhtmlHeading
            ? Number(child.name[1])
            : 0;
      if (level && hasVisibleText(child)) yield `${"#".repeat(Math.min(6, level))} `;
      yield* text(child);
      yield "\n";
    } else if (
      child.hasText &&
      (child.epubBlock ||
        [
          "blockquote",
          "figure",
          "figcaption",
          "aside",
          "address",
          "header",
          "footer",
          "article",
        ].includes(child.name))
    ) {
      yield LINE_START;
      yield* paragraphs(child);
      yield LINE_START;
    } else {
      if (["ol", "ul", "dl"].includes(child.name)) {
        if (!child.hasText) continue;
        yield LINE_START;
      }
      const block = ["li", "div", "section", "dt", "dd"].includes(child.name);
      // Like a thematic break, a nested block starts a new line once its content arrives.
      if (block) yield THEMATIC_BREAK;
      yield* paragraphs(child);
      if (block) yield "\n";
    }
  }
}
// Table repeats are positiveInteger; a space count (`text:c`) is nonNegativeInteger.
function repeatCount(value: string | undefined, min = 1): number {
  if (value === undefined) return 1;
  const count = Number(value);
  if (!/^[ \t\r\n]*\+?[0-9]+[ \t\r\n]*$/.test(value) || count < min)
    throw new Error("Invalid repeat count");
  return count;
}
function odfValue(cell: XmlNode): string {
  const type = cell.attrs["office:value-type"] ?? cell.attrs["value-type"];
  const attr = (name: string) => cell.attrs[`office:${name}`] ?? cell.attrs[name] ?? "";
  switch (type) {
    case "void":
      return "";
    case "string":
      return attr("string-value");
    case "boolean":
      return attr("boolean-value");
    case "date":
      return attr("date-value");
    case "time":
      return attr("time-value");
    case "currency":
      return attr("value").trim() ? `${attr("value")} ${attr("currency")}`.trim() : "";
    case "percentage":
      return attr("value").trim() ? `${attr("value")} [ODF value-type=percentage]` : "";
    default:
      return attr("value");
  }
}

const covered = (cell: XmlNode) => cell.name === "covered-table-cell";
function hasCellText(cell: XmlNode): boolean {
  if (covered(cell)) return false;
  if (cell.imageDescription !== undefined || odfValue(cell).trim()) return true;
  // Space markers can have enormous repeat counts; emptiness never requires expanding them.
  if (HIDDEN.has(cell.name) || cell.spaceCount !== undefined) return false;
  return cell.children.some((child) =>
    typeof child === "string" ? !!child.trim() : hasCellText(child),
  );
}
function epubSpan(value: string | undefined) {
  const digits = value?.match(/^[\t\n\f\r ]*\+?([0-9]+)/)?.[1];
  return digits === undefined ? 1 : Number(digits);
}

function* epubTableParts(node: XmlNode) {
  // Legacy XHTML places footers before the body. The table model reads them after the other rows.
  const footers: XmlNode[] = [];
  for (const part of node.children) {
    if (typeof part === "string") continue;
    if (part.name === "tfoot") footers.push(part);
    else yield part;
  }
  yield* footers;
}

function* epubTable(node: XmlNode): Generator<TextPart, void> {
  const occupiedUntil = new Uint32Array(512);
  let rowIndex = 0;
  let rowCount = 0;
  for (const part of epubTableParts(node)) {
    const rowGroup = ["thead", "tbody", "tfoot"].includes(part.name);
    if (!rowGroup && part.name !== "tr") continue;
    if (rowGroup) occupiedUntil.fill(0);
    for (const row of rowGroup ? children(part) : [part]) {
      if (row.name !== "tr") continue;
      rowIndex++;
      const cells = children(row)
        .filter((cell) => cell.name === "td" || cell.name === "th")
        .map((cell) => ({ cell, rowSpan: epubSpan(cell.attrs.rowspan) }));
      const lastText = cells.findLastIndex(({ cell }) => hasCellText(cell));
      if (lastText >= 0 && ++rowCount > 10_000) throw new Truncation("Row limit");
      if (lastText >= 0 && rowCount === 1) yield LINE_START;
      // An empty cell can still reserve columns in later rows.
      const lastCell = Math.max(
        lastText,
        cells.findLastIndex(({ rowSpan }) => rowSpan !== 1),
      );
      let column = 0;
      let lastColumn = 0;
      for (let index = 0; index <= lastCell; index++) {
        const { cell, rowSpan } = cells[index]!;
        while ((occupiedUntil[column] ?? 0) > rowIndex) column++;
        const width = Math.max(1, Math.min(1000, epubSpan(cell.attrs.colspan)));
        const endColumn = column + width;
        const inBounds = column < occupiedUntil.length;
        if (!inBounds && hasCellText(cell)) throw new Truncation("Column limit");
        if (rowSpan !== 1) {
          // A zero row span covers the rest of the row group.
          const endRow = rowSpan === 0 ? 0xffffffff : rowIndex + Math.min(65_534, rowSpan);
          const trackedEnd = Math.min(endColumn, occupiedUntil.length);
          for (let slot = column; slot < trackedEnd; slot++) {
            occupiedUntil[slot] = Math.max(occupiedUntil[slot]!, endRow);
          }
        }
        if (inBounds && index <= lastText) {
          if (column > lastColumn) yield "\t".repeat(column - lastColumn);
          yield CELL_START;
          yield* paragraphs(cell);
          yield { fallback: odfValue(cell) };
          yield CELL_END;
          lastColumn = column;
        }
        column = endColumn;
      }
      if (lastText >= 0) yield "\n";
    }
    if (rowGroup) occupiedUntil.fill(0);
  }
}

function* table(node: XmlNode): Generator<TextPart, void> {
  for (const caption of children(node)) {
    if (caption.name !== "caption") continue;
    yield LINE_START;
    yield* paragraphs(caption);
    yield LINE_START;
  }
  if (node.epubTable) {
    yield* epubTable(node);
    return;
  }
  let rowCount = 0;
  for (const row of all(node, "table-row", ["caption"])) {
    const cells = [...all(row, ["table-cell", "covered-table-cell"])];
    // ODS writers pad sheets with repeated empty rows and trailing cells.
    while (cells.length && !hasCellText(cells.at(-1)!)) cells.pop();
    if (!cells.length) continue;
    const repeat = repeatCount(row.attrs["number-rows-repeated"]);
    for (let index = 0; index < repeat; index++) {
      if (++rowCount > 10_000) throw new Truncation("Row limit");
      if (rowCount === 1) yield LINE_START;
      let column = 0;
      for (const cell of cells) {
        const count = repeatCount(cell.attrs["number-columns-repeated"]);
        for (let i = 0; i < count; i++) {
          if (++column > 512) throw new Truncation("Column limit");
          if (column > 1) yield { columnGap: 1 };
          // A merge hides the covered contents while preserving grid columns.
          if (covered(cell)) continue;
          yield CELL_START;
          yield* paragraphs(cell);
          yield { fallback: odfValue(cell) };
          yield CELL_END;
        }
      }
      yield "\n";
    }
  }
}

async function readArchiveParts(zip: Yauzl.ZipFile, extension: string) {
  if (zip.entryCount > 2048) throw new Truncation("Archive limit");
  const files = new Map<string, string>();
  const otherEntries = new Map<string, Yauzl.Entry>();
  let expanded = 0;
  const load = async (entry: Yauzl.Entry) => {
    if (entry.uncompressedSize > Math.max(1024, entry.compressedSize * 200))
      throw new Truncation("Archive limit");
    expanded += entry.uncompressedSize;
    if (expanded > MAX_EXPANDED) throw new Truncation("Expanded byte limit");
    const data = await NodeStreamConsumers.buffer(await zip.openReadStreamPromise(entry));
    // XML's BOM and initial '<' bytes distinguish both UTF-16 byte orders.
    const encoding =
      (data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0x3c && data[1] === 0)
        ? "utf-16le"
        : (data[0] === 0xfe && data[1] === 0xff) || (data[0] === 0 && data[1] === 0x3c)
          ? "utf-16be"
          : "utf-8";
    files.set(entry.fileName, new TextDecoder(encoding).decode(data));
  };
  for await (const entry of zip.eachEntry()) {
    if (entry.generalPurposeBitFlag & 1) throw new Error("Encrypted archive");
    if (/\.(xml|rels|xhtml|xht|html|htm|opf|svg)$/i.test(entry.fileName)) await load(entry);
    else if (extension === ".epub") otherEntries.set(entry.fileName, entry);
  }
  return {
    files,
    hasEpubTextPart: (name: string) => otherEntries.has(name),
    async loadEpubTextPart(name: string) {
      const entry = otherEntries.get(name);
      if (entry) {
        await load(entry);
        otherEntries.delete(name);
      }
    },
  };
}

const NOTEBOOK_CELL_TYPES = ["code", "markdown", "raw"];
// Node's stripper eats the text after a charset switch such as ESC ( 0, so strip ESC
// sequences as the preview does first. That helper skips C1 CSI, which Node leaves the
// intermediate and final bytes of (CSI Ps SP q, cursor style).
const NOTEBOOK_C1_INTERMEDIATE_CSI = /\u009b[0-?]*[ -/]+[@-~]/gu;
const stripNotebookControls = (text: string) =>
  NodeUtil.stripVTControlCharacters(
    terminalOutputPlainText(text.replace(NOTEBOOK_C1_INTERMEDIATE_CSI, "")),
  );

function* notebook(source: string): Generator<TextPart, void> {
  const book: unknown = JSON.parse(source.replace(/^\uFEFF/u, ""));
  if (!book || typeof book !== "object" || !("cells" in book) || !Array.isArray(book.cells))
    throw new Error("Invalid notebook");
  function* lines(value: unknown): Generator<string, void> {
    if (typeof value === "string") yield value;
    else if (Array.isArray(value))
      for (const line of value) {
        if (typeof line === "string") yield line;
      }
  }
  function outputText(value: unknown, stream = false): string {
    // Notebook fragments can split a terminal escape sequence or a CRLF pair.
    const text = [...lines(value)].join("");
    return stream
      ? notebookStreamText(text, stripNotebookControls)
      : stripNotebookControls(notebookStripEscStrings(text));
  }
  function* cellOutputParts(outputs: readonly unknown[]): Generator<string, void> {
    let needsLineBreak = false;
    function* line(text: string, keepEmpty = false) {
      if (keepEmpty || /[^\0]/u.test(text)) {
        if (needsLineBreak) yield "\n";
        needsLineBreak = !/\n\0*$/u.test(text);
      }
      yield text;
    }
    for (const group of notebookOutputGroups(outputs, (value) => [...lines(value)].join(""))) {
      if (group.kind === "stream") {
        yield* line(outputText(group.text, true));
        continue;
      }
      const output = group.output;
      if (!output || typeof output !== "object") continue;
      if ("text" in output)
        yield* line(
          outputText(output.text, "output_type" in output && output.output_type === "stream"),
        );
      else if (
        "data" in output &&
        output.data &&
        typeof output.data === "object" &&
        ("text/plain" in output.data ||
          "text/markdown" in output.data ||
          "text/latex" in output.data ||
          "application/json" in output.data)
      ) {
        const plain = outputText(
          "text/plain" in output.data ? output.data["text/plain"] : undefined,
        );
        let text = plain;
        const trimmedPlain = plain.trim();
        const markdownPlaceholder = trimmedPlain === "<IPython.core.display.Markdown object>";
        if (
          "text/markdown" in output.data &&
          (markdownPlaceholder || !NOTEBOOK_OUTPUT_TEXT.test(plain))
        ) {
          const markdown = outputText(output.data["text/markdown"]);
          if (!markdownPlaceholder || NOTEBOOK_OUTPUT_TEXT.test(markdown)) text = markdown;
        }
        if (
          "text/latex" in output.data &&
          (!NOTEBOOK_OUTPUT_TEXT.test(text) ||
            trimmedPlain === "<IPython.core.display.Math object>" ||
            trimmedPlain === "<IPython.core.display.Latex object>")
        ) {
          const latex = outputText(output.data["text/latex"]);
          if (NOTEBOOK_OUTPUT_TEXT.test(latex)) text = latex;
        }
        if (
          "application/json" in output.data &&
          (!NOTEBOOK_OUTPUT_TEXT.test(text) || text.trim() === "<IPython.core.display.JSON object>")
        ) {
          try {
            text = JSON.stringify(output.data["application/json"]);
          } catch {
            // Extremely nested display data need not hide the rest of the notebook.
          }
        }
        yield* line(text);
      } else if ("output_type" in output && output.output_type === "error") {
        const name = outputText("ename" in output ? output.ename : undefined);
        const value = outputText("evalue" in output ? output.evalue : undefined);
        const summary = [name, value].filter((part) => NOTEBOOK_OUTPUT_TEXT.test(part));
        if (summary.length) yield* line(summary.join(": "));
        if ("traceback" in output)
          for (const frame of lines(output.traceback)) {
            yield* line(stripNotebookControls(notebookStripEscStrings(frame)), true);
          }
      }
    }
  }
  for (const [index, cell] of book.cells.entries()) {
    if (index >= 10_000) throw new Truncation("Notebook cell limit");
    if (!cell || typeof cell !== "object") continue;
    const cellType = "cell_type" in cell ? cell.cell_type : undefined;
    const kind = NOTEBOOK_CELL_TYPES.find((type) => type === cellType) ?? "markdown";
    yield {
      notebookCell: `## Cell ${index + 1} (${kind})`,
      source: lines(cell.source),
      outputs: cellOutputParts(Array.isArray(cell.outputs) ? cell.outputs : []),
    };
  }
}

const MAX_RTF_DEPTH = 128;

function rtfGroupEnd(source: string, start: number, outerDepth: number) {
  // Match group boundaries without counting escaped braces or braces in binary data.
  const structure = /[{}]|\\(?:(bin)(?![a-z])(-?\d+)? ?|[\\{}])/gi;
  structure.lastIndex = start;
  let depth = outerDepth + 1;
  let token: RegExpExecArray | null;
  while (depth <= MAX_RTF_DEPTH && (token = structure.exec(source))) {
    if (token[0] === "{") depth++;
    else if (token[0] === "}") {
      if (--depth === outerDepth) return structure.lastIndex;
    } else if (token[1] === "bin") {
      const size = Number(token[2]);
      if (!Number.isSafeInteger(size) || size < 0) return;
      structure.lastIndex += size;
    }
  }
}

function rtfUnicodeDestination(
  source: string,
  start: number,
  outerDepth: number,
  verifiedThrough: number,
) {
  const ansiStart = /[\r\n]*\{/y;
  ansiStart.lastIndex = start;
  if (!ansiStart.test(source)) return;
  const ansiEnd = rtfGroupEnd(source, ansiStart.lastIndex, outerDepth);
  if (ansiEnd === undefined) return;

  const unicodeStart = /[\r\n]*\{[\r\n]*\\\*[\r\n]*\\ud(?![a-zA-Z]|-?\d) ?/y;
  unicodeStart.lastIndex = ansiEnd;
  if (!unicodeStart.test(source)) return;
  const body = unicodeStart.lastIndex;
  // An enclosing group already checked for balance also proves its nested groups close.
  const end = body < verifiedThrough ? verifiedThrough : rtfGroupEnd(source, body, outerDepth);
  if (end !== undefined) return { body, end };
}

const RTF_NESTED_CELL_END = Symbol("rtf-nested-cell-end");
const RTF_NON_WHITESPACE = /[\S\uFEFF]/u;
// A raised or lowered run that holds only a number, e.g. LibreOffice's `{\cs22\super\r\n2+}` or
// Word's `{\super\u8722\'2d3}`. Fallback text after \u is skipped by the \uc count in effect.
const RTF_SCRIPT_TOKEN = /\\([a-z]+)(-?\d+)? ?|\\'([\da-fA-F]{2})|[^\\{}]/y;
const RTF_SCRIPT_END = /^(?:nosupersub|plain|up0|dn0)$/;
const RTF_TEXT_CONTROL = /^(?:par|line|sect|page|column|tab|row|cell|nestcell)$/;

function isRtfScriptNumber(
  run: string,
  uc: number,
  font: number,
  symbolFonts: ReadonlySet<number>,
) {
  let text = "";
  let fallback = 0;
  let i = 0;
  for (let token; (RTF_SCRIPT_TOKEN.lastIndex = i), (token = RTF_SCRIPT_TOKEN.exec(run));) {
    i = RTF_SCRIPT_TOKEN.lastIndex;
    const [raw, control, value, hex] = token;
    if (raw === "\r" || raw === "\n") continue;
    if (fallback) {
      fallback--;
      continue;
    }
    if (control === "u") {
      const code = Number(value);
      const char = String.fromCharCode(code < 0 ? code + 65536 : code);
      text += symbolFonts.has(font) ? symbolText(char) : char;
      fallback = uc;
    } else if (control === "uc") uc = Number(value);
    else if (control === "f") font = Number(value);
    else if (control && RTF_SCRIPT_END.test(control + (value ?? "")))
      return scriptNumber("sup", text) !== null;
    else if (control) {
      // Font and formatting controls print nothing, so only text-producing ones split the number.
      if (text && (RTF_TEXT_CONTROL.test(control) || RTF_CHARACTERS.has(control))) return false;
    } else text += hex ? String.fromCharCode(Number.parseInt(hex, 16)) : raw;
  }
  return run[i] === "}" && scriptNumber("sup", text) !== null;
}

function* rtf(source: string): Generator<TextPart, void> {
  // \nestcell ends a nested cell without a delimiter; space it only from adjacent text.
  let last = "";
  let afterNestedCell = false;
  for (const part of rtfParagraphs(source)) {
    if (part === RTF_NESTED_CELL_END) {
      afterNestedCell = true;
      continue;
    }
    if (typeof part === "symbol") {
      yield part;
      continue;
    }
    const text = typeof part === "string" ? part.replaceAll("\0", "") : "\t";
    if (text) {
      if (afterNestedCell && RTF_NON_WHITESPACE.test(last) && RTF_NON_WHITESPACE.test(text[0]!))
        yield " ";
      afterNestedCell = false;
      last = text.at(-1)!;
    }
    yield part;
  }
}

type RtfBreak = { lineBreak: string; paragraph: RtfParagraph; text: string };
type RtfPart =
  | string
  | ColumnGap
  | typeof RTF_NESTED_CELL_END
  | typeof RTF_NOTE_START
  | typeof RTF_NOTE_END;
const RTF_PARAGRAPH_END = Symbol("rtf-paragraph-end");
const RTF_ROW_BREAK = Symbol("rtf-row-break");

// \pard and \intbl can follow the text they format. Stream the prefix and
// defer only the suffix starting at the first encoded break.
function* rtfParagraphs(source: string): Generator<RtfPart, void> {
  let pending: RtfBreak[] = [];
  let pendingLength = 0;
  function* resolve() {
    for (const { lineBreak, paragraph, text } of pending)
      yield (isRtfTableParagraph(paragraph) ? " " : lineBreak) + text;
    pending = [];
    pendingLength = 0;
  }
  try {
    for (const part of rtfParts(source)) {
      if (typeof part === "object" && "lineBreak" in part) {
        pending.push(part);
        pendingLength++;
      } else if (typeof part !== "string") {
        yield* resolve();
        if (part === RTF_ROW_BREAK) yield "\n";
        else if (part !== RTF_PARAGRAPH_END) yield part;
      } else if (pending.length) {
        pending.at(-1)!.text += part;
        pendingLength += part.length;
      } else yield part;
      if (pendingLength >= MAX_OUTPUT) yield* resolve();
    }
  } catch (error) {
    if (error instanceof Truncation) yield* resolve();
    throw error;
  }
  yield* resolve();
}

function* rtfParts(
  source: string,
): Generator<RtfPart | RtfBreak | typeof RTF_PARAGRAPH_END | typeof RTF_ROW_BREAK, void> {
  if (!source.startsWith("{\\rtf")) throw new Error("Invalid RTF document");
  const ansiDecoder: RtfDecoder = new TextDecoder("windows-1252");
  let state = {
    skip: false,
    deleted: undefined as boolean | undefined,
    hiddenText: undefined as boolean | undefined,
    styleHidden: false,
    styleDeleted: false,
    inheritedHidden: false,
    inheritedDeleted: false,
    paragraph: { inTable: false } as RtfParagraph,
    // A note or text box in a cell stays in that cell after its own \pard.
    storyInTable: false,
    uc: 1,
    font: 0,
    fontTable: false,
    fontFile: false,
    listText: false,
    stylesheet: false,
    definedStyle: undefined as RtfCharacterStyle | undefined,
    decoder: ansiDecoder,
    script: false as OdfScript,
  };
  const stack: Array<typeof state> = [];
  const openGroup = () => {
    stack.push({ ...state });
    state.paragraph = { inTable: state.paragraph.inTable };
    state.definedStyle = undefined;
    state.inheritedHidden = state.styleHidden;
    state.inheritedDeleted = state.styleDeleted;
    if (stack.length > MAX_RTF_DEPTH) throw new Truncation("RTF depth limit");
  };
  // A font's \cpg, else its \fcharset, not the document code page, encodes the bytes written in
  // that font. A \cpg inside \fontfile encodes the font's file name instead.
  const fontCharsets = new Map<number, RtfDecoder>();
  const fontCodePages = new Map<number, RtfDecoder>();
  // LibreOffice writes Symbol-font text as U+F020 to U+F0FF, as Word and Writer store it.
  const symbolFonts = new Set<number>();
  const symbolCharsetFonts = new Set<number>();
  let defaultFont = 0;
  const decoder = () =>
    fontCodePages.get(state.font) ?? fontCharsets.get(state.font) ?? state.decoder;
  const hidden = (run = state) =>
    run.skip || (run.deleted ?? run.styleDeleted) || (run.hiddenText ?? run.styleHidden);
  let encoded: Uint8Array | undefined;
  let encodedLength = 0;
  function* flushBytes(): Generator<string, void> {
    if (!encodedLength) return;
    const chunk = encoded!.subarray(0, encodedLength);
    encodedLength = 0;
    yield decoder().decode(chunk);
  }
  const lineBreak = (code: number): RtfBreak => ({
    lineBreak: String.fromCharCode(code),
    paragraph: state.paragraph,
    text: "",
  });
  // Tabs stay local to the cell. rtfParagraphs resolves line breaks at the paragraph boundary.
  const textCharacter = (code: number) => {
    if (code === 10 || code === 13) return lineBreak(code);
    const char = state.paragraph.inTable && code === 9 ? " " : String.fromCharCode(code);
    return state.script ? scriptText(char, state.script) : char;
  };
  function* emitByte(byte: number): Generator<string | RtfBreak, void> {
    const bullet =
      state.listText &&
      symbolCharsetFonts.has(state.font) &&
      !fontCodePages.has(state.font) &&
      RTF_LIST_BULLETS.get(0xf000 + byte);
    // No supported multibyte code page uses bytes below 0x30 as trail bytes.
    if (bullet || (!encodedLength && byte < 128) || (encodedLength && byte < 0x30)) {
      yield* flushBytes();
      yield bullet || textCharacter(byte);
      return;
    }
    // GB18030 spends up to 4 bytes per UTF-16 unit, so a full buffer decodes past MAX_OUTPUT.
    encoded ??= new Uint8Array(Math.min(source.length, MAX_OUTPUT * 4 + 4));
    if (encodedLength === encoded.length) yield* flushBytes();
    encoded[encodedLength++] = byte;
  }
  let fallback = 0;
  let verifiedThrough = 0;
  const footnoteStart = /[\r\n]*(?:\\\*[\r\n]*)?\\footnote(?![a-zA-Z]|-?\d) ?/y;
  const shapeInstructions = /\*[\r\n]*\\shpinst(?![a-z])/iy;
  const characterStyle = /\*[\r\n]*\\cs-?\d/y;
  const characterStyles = new Map<number, RtfCharacterStyle>();
  let footnoteDepth: number | undefined;
  const dropDownChoice = rtfDropDownChoices(source);
  let shownEntry: number | undefined;
  // Read ordinary printable ASCII as one span, but leave RTF syntax and encoded bytes
  // to the decoder. A multibyte code page may use an ASCII byte as its trailing byte.
  const plainAscii = /[\u0020-\u005b\u005d-\u007a|~]+/y;
  const hiddenRun = /[^\\{}]+/y;
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (char === "{" || char === "}") {
      yield* flushBytes();
      fallback = 0;
    }
    if (char === "{") {
      openGroup();
      footnoteStart.lastIndex = i + 1;
      if (footnoteStart.test(source)) {
        i = footnoteStart.lastIndex - 1;
        if (hidden() || footnoteDepth !== undefined) state.skip = true;
        else {
          footnoteDepth = stack.length;
          state.storyInTable = state.paragraph.inTable;
          yield RTF_NOTE_START;
        }
      }
    } else if (char === "}") {
      if (footnoteDepth === stack.length) {
        footnoteDepth = undefined;
        yield RTF_NOTE_END;
      }
      const parent = stack.pop();
      if (parent) closeRtfParagraph(state.paragraph, parent.paragraph);
      state = parent ?? state;
    } else if (char === "\\") {
      const rest = source.slice(i + 1, i + 80);
      const hex = /^'([0-9a-f]{2})/i.exec(rest);
      const word = /^([a-z]+)(-?\d+)? ?/i.exec(rest);
      if (hex) {
        if (fallback) fallback--;
        else if (!hidden()) yield* emitByte(Number.parseInt(hex[1]!, 16));
        i += 3;
      } else if (word) {
        i += word[0].length;
        const control = word[1]!;
        const value = Number(word[2]);
        if (control === "bin") {
          if (!Number.isSafeInteger(value) || value < 0)
            throw new Error("Invalid RTF binary length");
          i += value;
        }
        if (fallback) {
          fallback--;
          continue;
        }
        yield* flushBytes();
        if (control === "upr") {
          const unicode = rtfUnicodeDestination(source, i + 1, stack.length, verifiedThrough);
          if (unicode) {
            openGroup();
            verifiedThrough = unicode.end;
            i = unicode.body - 1;
          }
          continue;
        }
        if (
          [
            "fonttbl",
            "colortbl",
            "stylesheet",
            "info",
            "pict",
            "object",
            "fldinst",
            // Shape properties, and the drawing that repeats a shape for older readers.
            "sp",
            "shprslt",
            "nonesttables",
            "header",
            "headerf",
            "headerl",
            "headerr",
            "footer",
            "footerf",
            "footerl",
            "footerr",
          ].includes(control)
        )
          state.skip = true;
        if (control === "fldinst") {
          // LibreOffice saves a placeholder as a MACROBUTTON field with no result; Word and LibreOffice show its text.
          // Match only the header, so the reader decodes the text's escapes; (?![ \r\n]) keeps a failed match linear.
          const button =
            /^ *MACROBUTTON +[^\s\\{}]+ [ \r\n]*(?![ \r\n])(?=(?:[^\\{}]|\\[^])*\}\})/.exec(
              source.slice(i + 1, i + 4097),
            );
          const field = stack.at(-1);
          if (button && field && !hidden(field)) {
            state.skip = false;
            i += button[0].length;
          } else if (field && !hidden(field)) {
            shownEntry = dropDownChoice(i + 1);
            const glyph = rtfSymbolField(source, i + 1);
            if (glyph) yield glyph;
          }
        }
        // A drop-down form field with no cached result shows the entry its instruction picks.
        if (control === "ffl" && i + 1 === shownEntry) state.skip = false;
        if (control === "stylesheet") state.stylesheet = true;
        else if (control === "cs" && Number.isSafeInteger(value)) {
          if (state.stylesheet) {
            state.definedStyle = {};
            characterStyles.set(value, state.definedStyle);
          } else {
            state.styleHidden =
              rtfStyleFlag(characterStyles, value, "hiddenText") ?? state.inheritedHidden;
            state.styleDeleted =
              rtfStyleFlag(characterStyles, value, "deleted") ?? state.inheritedDeleted;
          }
        } else if (state.definedStyle && control === "sbasedon" && Number.isSafeInteger(value))
          state.definedStyle.basedOn = value;
        if (control === "fonttbl") state.fontTable = true;
        else if (control === "fontfile") state.fontFile = true;
        else if (control === "deff") state.font = defaultFont = value;
        else if (control === "f") {
          state.font = value;
          if (state.fontTable) {
            fontCharsets.delete(value);
            fontCodePages.delete(value);
            symbolCharsetFonts.delete(value);
            // The entry's name is its own text before ";", outside groups such as {\*\panose}.
            const entry = /^(?:\{[^{}]*\}|[^{};])*;/.exec(source.slice(i + 1, i + 400))?.[0] ?? "";
            const name = entry.replaceAll(/\{[^{}]*\}|\\[a-z]+-?\d* ?/gi, "").trim();
            if (name.toLowerCase() === "symbol;") symbolFonts.add(value);
            else symbolFonts.delete(value);
          }
        } else if (control === "fcharset" && state.fontTable) {
          const fontDecoder = rtfFontDecoder(value);
          if (value === 1) fontCharsets.delete(state.font);
          else if (fontDecoder) fontCharsets.set(state.font, fontDecoder);
          if (!state.fontFile && value === 2) symbolCharsetFonts.add(state.font);
          else if (!state.fontFile) symbolCharsetFonts.delete(state.font);
        } else if (control === "cpg" && state.fontTable && !state.fontFile) {
          const fontDecoder = rtfCodePageDecoder(value);
          if (fontDecoder) fontCodePages.set(state.font, fontDecoder);
        }
        if (control === "listtext" || control === "pntext") state.listText = true;
        // \intbl is a paragraph property, so it lasts until \pard resets the paragraph.
        if (control === "intbl" || control === "pard") {
          state.paragraph.inTable = control === "intbl" || state.storyInTable;
        } else if (control === "shptxt") {
          state.paragraph.textBox = true;
          state.storyInTable = state.paragraph.inTable;
        }
        // Like Word and ODF runs, a raised or lowered run keeps its position only when it is a number.
        if (["super", "sub", "up", "dn"].includes(control))
          state.script =
            value !== 0 &&
            isRtfScriptNumber(source.slice(i + 1, i + 200), state.uc, state.font, symbolFonts)
              ? control === "sub" || control === "dn"
                ? "subscript"
                : "superscript"
              : false;
        else if (control === "nosupersub") state.script = false;
        const visibility = state.definedStyle ?? state;
        if (control === "deleted") visibility.deleted = value !== 0;
        else if (control === "v") visibility.hiddenText = value !== 0;
        else if (control === "plain") {
          if (state.definedStyle) {
            state.definedStyle.deleted = false;
            state.definedStyle.hiddenText = false;
          }
          state.deleted = state.hiddenText = undefined;
          state.styleDeleted = state.inheritedDeleted = false;
          state.styleHidden = state.inheritedHidden = false;
          state.font = defaultFont;
          state.script = false;
        }
        if (control === "mac") state.decoder = new TextDecoder("macintosh");
        else if (control === "pc") state.decoder = rtfCodePageDecoder(437)!;
        else if (control === "pca") state.decoder = rtfCodePageDecoder(850)!;
        else if (control === "ansicpg") {
          const documentDecoder = rtfCodePageDecoder(value);
          if (!documentDecoder) throw new Error("Unsupported RTF code page");
          state.decoder = documentDecoder;
        } else if (control === "uc") {
          if (!Number.isSafeInteger(value) || value < 0)
            throw new Error("Invalid RTF fallback count");
          state.uc = value;
        } else if (control === "u") {
          const code = value < 0 ? value + 65536 : value;
          const bullet = state.listText && RTF_LIST_BULLETS.get(code);
          const glyph = symbolFonts.has(state.font) ? symbolGlyph(code) : undefined;
          if (!hidden()) yield bullet || textCharacter(glyph?.charCodeAt(0) ?? code);
          fallback = state.uc;
        } else if (!hidden() && control === "line") yield lineBreak(10);
        else if (!hidden() && ["par", "sect", "page", "column"].includes(control)) {
          if (state.paragraph.inTable && control === "par") {
            yield RTF_PARAGRAPH_END;
            yield " ";
          } else yield RTF_ROW_BREAK;
        } else if (!hidden() && RTF_TAB.test(control)) yield textCharacter(9);
        // Table structure survives tracked deletions; only the deleted cell text is dropped.
        else if (!state.skip && control === "row") yield RTF_ROW_BREAK;
        else if (!state.skip && control === "cell") yield { columnGap: 1 };
        else if (!state.skip && control === "nestcell") yield RTF_NESTED_CELL_END;
        else if (!hidden() && RTF_CHARACTERS.has(control)) yield RTF_CHARACTERS.get(control)!;
      } else {
        i++;
        if (fallback) fallback--;
        else if (!hidden() && ["\\", "{", "}"].includes(rest[0]!))
          yield* emitByte(rest[0]!.charCodeAt(0));
        else {
          yield* flushBytes();
          // Shape instructions can contain a text box. OpenOffice also stars character styles in body runs.
          shapeInstructions.lastIndex = i;
          characterStyle.lastIndex = i;
          if (rest[0] === "*" && !shapeInstructions.test(source) && !characterStyle.test(source))
            state.skip = true;
          // A backslash before a line break is \par; TextEdit ends paragraphs this way.
          else if (!hidden() && (rest[0] === "\n" || rest[0] === "\r")) {
            yield RTF_PARAGRAPH_END;
            yield state.paragraph.inTable ? " " : RTF_ROW_BREAK;
          } else if (!hidden() && RTF_CHARACTERS.has(rest[0]!)) yield RTF_CHARACTERS.get(rest[0]!)!;
        }
      }
    } else if (char !== "\n" && char !== "\r") {
      if (fallback) fallback--;
      else if (!hidden()) {
        plainAscii.lastIndex = i;
        const run =
          !encodedLength && !state.script && footnoteDepth === undefined
            ? plainAscii.exec(source)
            : null;
        if (run) {
          yield run[0];
          i = plainAscii.lastIndex - 1;
        } else yield* emitByte(char.charCodeAt(0));
      } else {
        hiddenRun.lastIndex = i;
        if (hiddenRun.test(source)) i = hiddenRun.lastIndex - 1;
      }
    }
  }
  yield* flushBytes();
}

async function* document(path: string, extension: string): AsyncGenerator<TextPart, void> {
  if ((await NodeFSP.stat(path)).size > MAX_INPUT) throw new Truncation("Input byte limit");
  if (extension === ".ipynb") {
    yield* notebook(await NodeFSP.readFile(path, "utf8"));
    return;
  }
  if (extension === ".rtf") {
    yield* rtf((await NodeFSP.readFile(path)).toString("latin1"));
    return;
  }
  const zip = await Yauzl.openPromise(path, {
    autoClose: false,
    validateEntrySizes: true,
    strictFileNames: true,
  });
  try {
    const { files, hasEpubTextPart, loadEpubTextPart } = await readArchiveParts(zip, extension);
    // OPC part names compare case-insensitively for ASCII letters; exact names win.
    const foldAscii = (name: string) => name.replaceAll(/[A-Z]/gu, (char) => char.toLowerCase());
    const folded = new Map<string, string>();
    for (const name of files.keys())
      if (!folded.has(foldAscii(name))) folded.set(foldAscii(name), name);
    const part = (name: string) => (files.has(name) ? name : (folded.get(foldAscii(name)) ?? name));
    const has = (name: string) => files.has(part(name));
    const notes: string[] = [];
    const skip = (name: string) =>
      notes.push(`\n[Skipped document part: ${name} (missing or invalid XML).]\n`);
    const read = (
      name: string,
      odfTextStyles?: OdfTextStyles,
      odfHiddenLayers?: Set<string>,
      partial?: boolean,
      linkedPart?: (reference: string) => XmlNode | undefined,
    ): XmlNode => {
      try {
        const data = files.get(part(name));
        if (!data) throw new Error("Missing document part");
        return xml(data, extension, odfTextStyles, odfHiddenLayers, partial, linkedPart);
      } catch (error) {
        if (error instanceof Truncation) throw error;
        skip(name);
        return { name: "root", attrs: {}, children: [] };
      }
    };
    // Text parts past the node limit keep what was read before it, and the text ends after them.
    // Parts that decide structure or visibility (relationships, styles) still fail whole.
    const readText = (
      name: string,
      odfTextStyles?: OdfTextStyles,
      odfHiddenLayers?: Set<string>,
      linkedPart?: (reference: string) => XmlNode | undefined,
    ) => read(name, odfTextStyles, odfHiddenLayers, true, linkedPart);
    const endIfCut = (tree: XmlNode) => {
      if (tree.truncated) throw new Truncation("XML node limit");
    };
    if ([".odt", ".ods", ".odp"].includes(extension)) {
      const odfFamily = (): OdfStyleFamily => ({ common: new Map(), automatic: new Map() });
      // Impress and Calc save raised and hidden runs with the same text styles as Writer.
      const odfTextStyles: OdfTextStyles = {
        text: odfFamily(),
        paragraph: odfFamily(),
        fonts: new Map(),
        taskBullets: new Map(),
      };
      // Layers are declared in styles.xml and referenced by draw:layer on each object.
      const odfHiddenLayers = extension === ".odp" ? new Set<string>() : undefined;
      const namedStyles = files.get(part("styles.xml"));
      if (namedStyles !== undefined) {
        try {
          xml(namedStyles, extension, odfTextStyles, odfHiddenLayers);
        } catch {
          // A partial or oversized optional styles part must not hide otherwise readable text.
          odfTextStyles.text = odfFamily();
          odfTextStyles.paragraph = odfFamily();
          odfTextStyles.fonts.clear();
          odfTextStyles.taskBullets.clear();
          odfHiddenLayers?.clear();
        }
      }
      // Writer and Impress save each formula as MathML in its own object folder, read like EPUB MathML.
      const formulas = new Map<string, XmlNode | undefined>();
      const odfFormula =
        extension === ".odt" || extension === ".odp"
          ? (href: string) => {
              const name = part(`${NodePath.posix.normalize(href).replace(/\/$/, "")}/content.xml`);
              if (!formulas.has(name)) {
                let math: XmlNode | undefined;
                try {
                  const formula = files.get(name);
                  math = formula
                    ? children(xml(formula, ".epub")).find((m) => m.name === "math")
                    : undefined;
                  // Linear formulas such as x still need spaces kept around them, like composite ones.
                  if (math) math.mathExpression = true;
                } catch {
                  // A damaged formula part must not hide the rest of the document.
                }
                formulas.set(name, math);
              }
              return formulas.get(name);
            }
          : undefined;
      const content = readText("content.xml", odfTextStyles, odfHiddenLayers, odfFormula);
      if (extension === ".odt") {
        yield* separateMathExpressions(
          paragraphs(
            children(children(content)[0]).find((child) => child.name === "body") ?? content,
          ),
        );
      } else {
        let index = 0;
        for (const part of all(content, extension === ".ods" ? "table" : "page")) {
          if (extension === ".ods") {
            const name = part.attrs.name?.trim() ? part.attrs.name : "Untitled";
            yield `\n\n## Sheet: ${singleLineSheetName(name)}\n`;
            yield* table(part);
            continue;
          }
          yield `\n\n## Slide ${++index}\n`;
          // Impress saves slide fields as placeholders and names an untitled slide "pageN".
          const name = part.odfSlideName;
          for (const field of all(part, ["page-number", "page-name"])) {
            if (field.name === "page-number" && field.children.join("") === "<number>")
              field.children = [String(index)];
            if (field.odfSlideNameField)
              field.children = [name && name !== `page${index}` ? name : `Slide ${index}`];
          }
          const notes = children(part).find((child) => child.name === "notes");
          yield* separateMathExpressions(
            paragraphs({
              ...part,
              children: part.children.filter((child) => child !== notes),
            }),
          );
          if (notes && hasCellText(notes)) {
            yield "\nNotes:\n";
            yield* separateMathExpressions(paragraphs(notes));
          }
        }
      }
      endIfCut(content);
    } else if (extension === ".epub") {
      const rootfileAttrs = all(read("META-INF/container.xml"), "rootfile").next().value?.attrs;
      const fullPath = rootfileAttrs?.["full-path"] ?? "";
      let rootfile = fullPath.trim();
      if (!rootfile) {
        if (!notes.length) skip("EPUB package");
        yield* notes;
        return;
      }
      const mediaType = rootfileAttrs?.["media-type"]?.trim().toLowerCase();
      const hasLazyPackage = (name: string) =>
        (!mediaType || mediaType === "application/oebps-package+xml") && hasEpubTextPart(name);
      const hasPackage = (name: string) => has(name) || hasLazyPackage(name);
      const resolvePackage = (name: string) => {
        try {
          const decoded = decodeURIComponent(name);
          if (files.has(decoded) || hasLazyPackage(decoded)) return decoded;
          if (!hasPackage(name)) {
            const normalized = NodePath.posix.normalize(decoded);
            if (files.has(normalized) || hasLazyPackage(normalized)) return normalized;
          }
        } catch {}
        return name;
      };
      rootfile = resolvePackage(rootfile);
      // The padding can belong to the ZIP entry name itself.
      if (fullPath !== rootfile && !hasPackage(rootfile)) {
        const literal = resolvePackage(fullPath);
        if (hasPackage(literal)) rootfile = literal;
      }
      if (hasLazyPackage(rootfile)) await loadEpubTextPart(rootfile);
      const packageXml = read(rootfile);
      const packageDir = NodePath.posix.dirname(rootfile);
      const items = new Map(
        [...all(packageXml, "item")].flatMap((item) => {
          const id = item.attrs.id?.trim();
          return id ? [[id, item.attrs] as const] : [];
        }),
      );
      function chapterPath(href: string, isTextDocument: boolean, requireEntry: boolean) {
        const rawPath = href.split(/[?#]/, 1)[0]!;
        const literal = NodePath.posix.join(packageDir, rawPath);
        const available = (entry: string) =>
          has(entry) || (isTextDocument && hasEpubTextPart(entry));
        // Like the preview, prefer decoded paths but allow a literal % in a ZIP entry.
        try {
          const decoded = NodePath.posix.join(packageDir, decodeURIComponent(rawPath));
          if (available(decoded)) return decoded;
          if (decoded !== literal && available(literal)) return literal;
          return requireEntry ? undefined : decoded;
        } catch {
          return available(literal) ? literal : undefined;
        }
      }
      let index = 0;
      for (const item of all(packageXml, "itemref")) {
        yield `\n\n## Chapter ${++index}\n`;
        let source = items.get(item.attrs.idref?.trim() ?? "");
        const seen = new Set<string>();
        let isTextDocument = false;
        let name: string | undefined;
        while (source) {
          const mime = source["media-type"]?.trim().toLowerCase();
          isTextDocument = EPUB_TEXT_MEDIA_TYPES.has(mime ?? "");
          const fallback = source.fallback?.trim();
          const href = source.href?.trim();
          if (href && (!fallback || !mime || isTextDocument)) {
            name = chapterPath(href, isTextDocument, Boolean(fallback));
            if (name) break;
          }
          if (!fallback || seen.has(fallback)) break;
          seen.add(fallback);
          source = items.get(fallback);
        }
        if (!name) {
          skip(`chapter ${index}`);
          continue;
        }
        if (isTextDocument) await loadEpubTextPart(name);
        const chapter = readText(name);
        yield* separateMathExpressions(paragraphs(chapter));
        endIfCut(chapter);
      }
    } else throw new Error("Unsupported document");
    yield* notes;
  } finally {
    zip.close();
  }
}

// Undefined when the text holds only spaces and tabs, so the line state carries over.
function endsMidLine(text: string) {
  let index = text.length - 1;
  while (text[index] === " " || text[index] === "\t") index--;
  return index < 0 ? undefined : text[index] !== "\n";
}

// Straight quotes and guillemets are left out: depending on the language they also close.
const DESCRIPTION_QUOTE_PAIRS = new Map([
  ["„", "“"],
  ["“", "”"],
  ["‚", "‘"],
  ["‘", "’"],
]);

export async function extractDocumentText(path: string, extension: string): Promise<string> {
  let result = "";
  let remaining = MAX_OUTPUT;
  let cellDepth = 0;
  let started = false;
  let space = false;
  let midLine = false;
  const preformatted: Array<{ start: number; end: number }> = [];
  let pendingThematicBreak: string | undefined;
  let rtfNote: string | undefined;
  let endsAtDescriptionBoundary = false;
  const quoteClosers: string[] = [];
  let previousCharacter = "";
  // EPUB alt text can represent an inline glyph, such as the dollar sign in a price.
  const descriptionBoundaryEnd =
    extension === ".epub"
      ? /[\p{L}\p{M}\p{N}_]$/u
      : /[\p{L}\p{M}\p{N}_\p{Sentence_Terminal}\p{Pe}\p{Pf},;:…]['"]?$/u;
  let afterImageDescription = false;
  let truncated = false;
  const takeRaw = (raw: string) => {
    const value = raw.slice(0, remaining).replaceAll("\0", "");
    remaining -= Math.min(raw.length, remaining);
    return value;
  };
  let notebookTail = "\n\n";
  const notebookPadding = (gap: "\n" | "\n\n") =>
    gap.slice(/\n\r?\n$/u.test(notebookTail) ? 2 : notebookTail.endsWith("\n") ? 1 : 0);
  const appendNotebook = (value: string) => {
    if (!value) return;
    result += value;
    notebookTail = (notebookTail + value.slice(-3)).slice(-3);
  };
  const writeNotebook = (raw: string) => {
    appendNotebook(takeRaw(raw));
    if (remaining === 0) throw new Truncation("Output budget");
  };
  try {
    // Charge raw text before normalization so repeated whitespace also exhausts the budget.
    for await (let part of document(path, extension)) {
      if (isMathBoundary(part)) continue;
      if (part === RTF_NOTE_START) {
        rtfNote = "";
        continue;
      }
      if (part === RTF_NOTE_END) {
        const content = rtfNote!;
        const end = Math.max(content.trimEnd().length, content.lastIndexOf("\uFEFF") + 1);
        rtfNote = undefined;
        if (end === 0) continue;
        result += content.slice(0, end);
        part = "]";
      }
      if (part === CELL_START) {
        if (cellDepth++ === 0) {
          started = false;
          space = false;
          quoteClosers.length = 0;
          previousCharacter = "";
        } else if (started) space = true;
        continue;
      }
      if (part === CELL_END) {
        remaining -= pendingThematicBreak?.length ?? 0;
        pendingThematicBreak = undefined;
        cellDepth--;
        if (cellDepth > 0 && started) space = true;
        continue;
      }
      if (part === THEMATIC_BREAK) {
        if (midLine) pendingThematicBreak ??= "";
        continue;
      }
      if (part === LINE_START || part === PRE_START || part === PRE_END) {
        if (extension === ".epub") {
          if (part === PRE_START) preformatted.push({ start: result.length, end: MAX_OUTPUT });
          if (part === PRE_END) preformatted.at(-1)!.end = result.length;
        }
        // Start a new line unless the text before it already ended one.
        if (!midLine) continue;
        part = "\n";
      }
      let raw: string;
      let isImageDescription = false;
      let isColumnGap = false;
      if (typeof part === "string") raw = part;
      else if ("columnGap" in part) {
        raw = "\t".repeat(part.columnGap);
        isColumnGap = true;
      } else if ("imageDescription" in part) {
        raw = part.imageDescription;
        isImageDescription = true;
      } else if ("notebookCell" in part) {
        writeNotebook(notebookPadding("\n\n") + part.notebookCell);
        let firstSource = true;
        for (const source of part.source) {
          if (!source) continue;
          if (firstSource && /[^\0]/u.test(source)) {
            writeNotebook("\n");
            firstSource = false;
          }
          writeNotebook(source);
        }
        const heading = notebookPadding("\n") + NOTEBOOK_OUTPUT_HEADING;
        // Charge leading whitespace as it arrives, but render it only with readable output.
        let pending: string | undefined = "";
        for (const output of part.outputs) {
          if (pending !== undefined && NOTEBOOK_OUTPUT_TEXT.test(output.slice(0, remaining))) {
            const roomAfterHeading = Math.max(0, remaining - heading.length);
            const fittingOutput =
              output.length < roomAfterHeading
                ? output
                : output.slice(0, roomAfterHeading).replace(TRAILING_HIGH_SURROGATE, "");
            if (!NOTEBOOK_OUTPUT_TEXT.test(fittingOutput)) throw new Truncation("Output budget");
            writeNotebook(heading);
            appendNotebook(pending);
            pending = undefined;
          }
          const value = takeRaw(output);
          if (pending !== undefined) pending += value;
          else appendNotebook(value);
          if (remaining === 0) throw new Truncation("Output budget");
        }
        continue;
      } else {
        if (started) continue;
        raw = part.fallback;
      }
      if (pendingThematicBreak !== undefined) {
        const next = pendingThematicBreak + raw;
        const hasContent = /[^ \t]/u.test(raw);
        // Inline markup can split significant indentation across chunks.
        if (!hasContent && next.length < remaining) {
          pendingThematicBreak = next;
          continue;
        }
        raw = hasContent && !/^[ \t]*\n/u.test(raw) ? "\n" + next : next;
        pendingThematicBreak = undefined;
      }
      // Resolve image boundaries here, after inline markup has been flattened.
      // Pending cell whitespace has already used its share of the output budget.
      if (
        (isImageDescription || afterImageDescription) &&
        endsAtDescriptionBoundary &&
        !(cellDepth > 0 && started && space)
      ) {
        const start = /^\u00ad*(\S)/u.exec(raw)?.[1];
        if (
          start !== undefined &&
          (isImageDescription || start !== quoteClosers.at(-1)) &&
          (/[\p{L}\p{M}\p{N}_\p{Ps}]/u.test(start) || DESCRIPTION_QUOTE_PAIRS.has(start))
        )
          raw = " " + raw;
      }
      if (rtfNote === "" && RTF_NON_WHITESPACE.test(raw.replaceAll("\0", "")))
        result += takeRaw("[Note: ");
      let value = takeRaw(raw);
      if (cellDepth) {
        value = value.replaceAll(/\s+/g, " ");
        const trimmed = value.trim();
        if (trimmed) {
          const separator = started && (space || value.startsWith(" ")) ? " " : "";
          started = true;
          midLine = true;
          space = value.endsWith(" ");
          value = separator + trimmed;
        } else {
          space = value.endsWith(" ") || (!value && space);
          value = "";
        }
      } else {
        // Trim leading text whitespace here so leading table column gaps survive trimEnd().
        if (!result && !isColumnGap) value = value.trimStart();
        midLine = endsMidLine(value) ?? midLine;
      }
      if (rtfNote === undefined) result += value;
      else rtfNote += rtfNote === "" ? value.replace(/^[^\S\uFEFF]+/u, "") : value;
      if ([".epub", ".odt", ".ods", ".odp"].includes(extension)) {
        // Soft hyphens stay in the output but do not decide where a visible word ends.
        let end = value.length;
        while (value[end - 1] === "\u00ad") end--;
        if (end > 0) {
          // Description quotes are independent of the surrounding prose.
          const closers = isImageDescription ? [] : quoteClosers;
          const precedingRun = isImageDescription ? "" : previousCharacter;
          let endsWithOpeningQuote = false;
          for (const match of value.matchAll(/[„“”‚‘’]/gu)) {
            const mark = match[0];
            if (mark === closers.at(-1)) closers.pop();
            else {
              const closer = DESCRIPTION_QUOTE_PAIRS.get(mark);
              if (closer === undefined) continue;
              closers.push(closer);
              endsWithOpeningQuote = match.index === end - 1;
            }
          }
          endsAtDescriptionBoundary =
            !endsWithOpeningQuote &&
            descriptionBoundaryEnd.test(precedingRun + value.slice(Math.max(0, end - 3), end));
          afterImageDescription = isImageDescription;
          previousCharacter = value.charAt(end - 1);
        }
      }
      if (remaining === 0) throw new Truncation("Output budget");
    }
  } catch (error) {
    if (!(error instanceof Truncation)) throw error;
    truncated = true;
  }
  if (rtfNote !== undefined) result += rtfNote;
  // Blank lines can be part of a string literal in a notebook or an EPUB code block.
  const blankLines = /\n(?:[ \t]*\n){2,}/g;
  if (preformatted.length) {
    const ranges = preformatted.values();
    let range = ranges.next().value;
    result = result
      .replaceAll(blankLines, (lines, offset: number) => {
        while (range && range.end <= offset) range = ranges.next().value;
        // Keep only internal runs, not gaps between a block and the surrounding prose.
        return range && range.start < offset && offset + lines.length < range.end ? lines : "\n\n";
      })
      .trimEnd();
  } else if (extension !== ".ipynb") result = result.replaceAll(blankLines, "\n\n").trimEnd();
  if (!result && !truncated) throw new Error("No text extracted");
  if (!truncated) return result;
  const prefix = result.replace(TRAILING_HIGH_SURROGATE, "");
  return (extension === ".ipynb" ? prefix : prefix.trimEnd()) + TRUNCATED;
}
