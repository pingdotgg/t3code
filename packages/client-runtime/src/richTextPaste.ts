import { detectPastedSecrets } from "./secretRequest.ts";

/** Parsed clipboard HTML: the browser's parser supplies it on web, parse5 on mobile. */
export type PastedHtmlNode =
  | string
  | {
      /** Lowercase, or empty for a fragment. */
      readonly tag: string;
      readonly attribute: (name: string) => string | null | undefined;
      readonly children: ReadonlyArray<PastedHtmlNode>;
    };
type PastedElement = Exclude<PastedHtmlNode, string>;

/** Pages do not nest this deep; past it the paste stays plain instead of overflowing the stack. */
export const MAX_PASTED_HTML_DEPTH = 200;

const FORMAT_TAG = /<(?:b|strong|em|i|del|s|strike|code|pre|h[1-6]|ul|ol|blockquote|table)[\s>]/i;
const LINK_TAG = /<a\s/i;
// Browsers and Google Docs write copied formatting as styles on spans.
const FORMAT_STYLE = /font-weight:\s?(?:bold|[6-9]00)|font-style:\s?italic|line-through/i;

const DROPPED_TAGS = new Set(["script", "style", "template", "head", "img", "picture"]);
// Whether a page showed these is not in the HTML, so they go only once their text fails to match.
const USUALLY_HIDDEN_TAGS = new Set(["title", "noscript", "desc", "metadata"]);
const PARAGRAPH_TAGS = new Set(["p", "dl", "figure", "details"]);
const BLOCK_TAGS = new Set(
  (
    "div section article address aside center dd dt fieldset figcaption footer form header main " +
    "nav summary caption tr"
  ).split(" "),
);

interface Style {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly code: boolean;
  readonly href: string;
  /** Marks written only as styles, which a browser also uses for the look of the whole page. */
  readonly styled: { readonly bold: boolean; readonly italic: boolean; readonly strike: boolean };
  readonly heading: boolean;
  readonly keepsSpace: boolean;
  /** Code views color their tokens with bold and italics that are not the author's. */
  readonly codeFont: boolean;
  readonly hidden: boolean;
}
type Mark = "bold" | "italic" | "strike";
const MARKS: ReadonlyArray<readonly [Mark, string]> = [
  ["bold", "**"],
  ["strike", "~~"],
  ["italic", "*"],
];
const PLAIN_STYLE: Style = {
  bold: false,
  italic: false,
  strike: false,
  code: false,
  href: "",
  styled: { bold: false, italic: false, strike: false },
  heading: false,
  keepsSpace: false,
  codeFont: false,
  hidden: false,
};

interface Run {
  readonly text: string;
  readonly style: Style;
}
interface Line {
  readonly prefix: string;
  /** Verbatim lines, such as code, are written as they are. */
  readonly runs: ReadonlyArray<Run> | string;
}
interface Container {
  readonly first: string;
  readonly rest: string;
  used: boolean;
}

/** Visibility inherits, but a visible descendant can override a hidden ancestor. */
function isHidden(element: PastedElement, inherited: boolean): boolean {
  const visibility = /(?:^|;)\s*visibility:\s*(\w+)/i.exec(element.attribute("style") ?? "")?.[1];
  return visibility ? /^(?:hidden|collapse)$/i.test(visibility) : inherited;
}

function styleOf(element: PastedElement, parent: Style): Style {
  const { tag } = element;
  const css = (element.attribute("style") ?? "").toLowerCase();
  const declared = new Map<string, string>();
  for (const declaration of css.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon > 0) declared.set(declaration.slice(0, colon).trim(), declaration.slice(colon + 1));
  }
  const value = (name: string) => declared.get(name)?.trim() ?? "";
  const codeFont = parent.codeFont || /mono|consol|courier|menlo|monaco/.test(value("font-family"));
  const fromStyle = (mark: Mark, on: boolean, off: boolean, byTag: boolean) => {
    if (off) return { on: false, styled: false };
    if (byTag) return { on: true, styled: false };
    if (on && !codeFont && !parent[mark]) return { on: true, styled: true };
    return { on: parent[mark], styled: parent.styled[mark] };
  };
  const heading = parent.heading || /^h[1-6]$/.test(tag) || tag === "th";
  const weight = value("font-weight");
  const bold = fromStyle(
    "bold",
    /^(?:bold|[6-9]00)$/.test(weight),
    /^(?:normal|[1-5]00)$/.test(weight),
    tag === "b" || tag === "strong",
  );
  const slant = value("font-style");
  const italic = fromStyle(
    "italic",
    slant === "italic",
    slant === "normal",
    tag === "i" || tag === "em",
  );
  const struck = `${value("text-decoration")} ${value("text-decoration-line")}`;
  const strike = fromStyle(
    "strike",
    struck.includes("line-through"),
    false,
    tag === "s" || tag === "del" || tag === "strike",
  );
  const href = tag === "a" ? (element.attribute("href") ?? "").trim() : "";
  const space = value("white-space");
  return {
    // Headings and header cells are already bold.
    bold: bold.on && !heading,
    italic: italic.on,
    strike: strike.on,
    code: parent.code || tag === "code" || tag === "pre",
    href: /^(?:https?:\/\/|mailto:)/i.test(href) ? href : parent.href,
    styled: { bold: bold.styled, italic: italic.styled, strike: strike.styled },
    heading,
    keepsSpace: tag === "pre" || (space ? /^(?:pre|break-spaces)/.test(space) : parent.keepsSpace),
    codeFont,
    hidden: isHidden(element, parent.hidden),
  };
}

function isDropped(element: PastedElement, dropUsuallyHidden: boolean): boolean {
  return (
    DROPPED_TAGS.has(element.tag) ||
    (dropUsuallyHidden && USUALLY_HIDDEN_TAGS.has(element.tag)) ||
    element.attribute("hidden") != null ||
    /(?:^|;)\s*display:\s*none/i.test(element.attribute("style") ?? "")
  );
}

const isSpace = (character: string) =>
  character <= " " || (character > "\u007f" && /\s/.test(character));
// List markers are not HTML text, but some apps write them into the plain text.
const LIST_MARKER = /(?:\d{1,9}[.)]|[•◦▪‣·*+-])(?=\s)/y;

/** Whether the HTML shows the same visible characters, in order, as the plain text. */
function describesSameText(root: PastedHtmlNode, plain: string, dropUsuallyHidden: boolean) {
  let position = 0;
  const skipSpace = () => {
    while (position < plain.length && isSpace(plain[position]!)) position += 1;
  };
  const visit = (
    node: PastedHtmlNode,
    hidden: boolean,
    item: { started: boolean } | null,
  ): boolean => {
    if (typeof node !== "string") {
      if (isDropped(node, dropUsuallyHidden)) return true;
      const ownHidden = isHidden(node, hidden);
      const ownItem = node.tag === "li" ? { started: false } : item;
      return node.children.every((child) => visit(child, ownHidden, ownItem));
    }
    if (hidden) return true;
    for (const character of node) {
      if (isSpace(character)) continue;
      skipSpace();
      if (item && !item.started) {
        item.started = true;
        if (!plain.startsWith(character, position)) {
          LIST_MARKER.lastIndex = position;
          if (LIST_MARKER.test(plain)) position = LIST_MARKER.lastIndex;
          skipSpace();
        }
      }
      if (!plain.startsWith(character, position)) return false;
      position += character.length;
    }
    return true;
  };
  if (!visit(root, false, null)) return false;
  skipSpace();
  return position === plain.length;
}

function fenced(marker: string, text: string, atLeast: number): string {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return marker.repeat(longest >= atLeast ? longest + 1 : atLeast);
}

function writeCode(code: string): string {
  const fence = fenced("`", code, 1);
  const pad = code.startsWith("`") || code.endsWith("`") ? " " : "";
  return `${fence}${pad}${code}${pad}${fence}`;
}

/** Wraps the text between the edge spaces, which would keep the markers from working. */
function wrapped(text: string, wrap: (inner: string) => string): string {
  const inner = text.trim();
  if (!inner) return text;
  const start = text.indexOf(inner);
  return text.slice(0, start) + wrap(inner) + text.slice(start + inner.length);
}

function writeRuns(runs: ReadonlyArray<Run>, ignored: ReadonlySet<Mark>, depth = 0): string {
  const keyOf = ({ style }: Run): string => {
    if (depth === 0) return style.href;
    const mark = MARKS[depth - 1]?.[0];
    if (mark === undefined) return style.code ? "code" : "";
    return style[mark] && !(style.styled[mark] && ignored.has(mark)) ? mark : "";
  };
  let out = "";
  for (let index = 0; index < runs.length;) {
    const key = keyOf(runs[index]!);
    let end = index + 1;
    while (end < runs.length && keyOf(runs[end]!) === key) end += 1;
    const group = runs.slice(index, end);
    index = end;
    if (depth > MARKS.length) {
      const text = group.map((run) => run.text).join("");
      if (key) out += wrapped(text, writeCode);
      else out += group[0]!.style.href ? text.replace(/[[\]]/g, "\\$&") : text;
      continue;
    }
    const inner = writeRuns(group, ignored, depth + 1);
    if (!key) out += inner;
    else if (depth === 0) {
      const next = runs[end]?.text;
      out += wrapped(inner, (label) =>
        label === key && (next === undefined || isSpace(next[0]!))
          ? label
          : `[${label}](${key.replace(/[\s()<>\\]/g, encodeCharacter)})`,
      );
    } else {
      const marker = MARKS[depth - 1]![1];
      // Text holding the marker's own character would end the emphasis early.
      const clashes = group.some((run) => !run.style.code && run.text.includes(marker[0]!));
      out += clashes ? inner : wrapped(inner, (text) => `${marker}${text}${marker}`);
    }
  }
  return out;
}
const encodeCharacter = (character: string) =>
  `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;

const isCell = (node: PastedHtmlNode): node is PastedElement =>
  typeof node !== "string" && (node.tag === "td" || node.tag === "th");

function tableRows(table: PastedElement): PastedElement[] {
  return table.children.flatMap((child) => {
    if (typeof child === "string") return [];
    if (child.tag === "tr") return [child];
    return /^t(?:head|body|foot)$/.test(child.tag) ? tableRows(child) : [];
  });
}

const spanOf = (cell: PastedElement, name: string) =>
  Math.min(50, Math.max(1, Number.parseInt(cell.attribute(name) ?? "", 10) || 1));

class MarkdownWriter {
  readonly lines: Line[] = [];
  readonly #containers: Container[] = [];
  readonly #dropUsuallyHidden: boolean;
  #runs: Run[] = [];
  #blankBefore = false;
  hasFormat = false;
  hasLink = false;

  constructor(dropUsuallyHidden: boolean) {
    this.#dropUsuallyHidden = dropUsuallyHidden;
  }

  #push(runs: Line["runs"]): void {
    if (this.#blankBefore && this.lines.length > 0) {
      const open = this.#containers.filter((container) => container.used);
      this.lines.push({ prefix: open.map(({ rest }) => rest).join(""), runs: "" });
    }
    this.#blankBefore = false;
    let prefix = "";
    for (const container of this.#containers) {
      prefix += container.used ? container.rest : container.first;
      container.used = true;
    }
    this.lines.push({ prefix, runs });
  }

  endLine(): void {
    const runs = this.#runs;
    this.#runs = [];
    if (runs.some(({ text }) => text.trim())) this.#push(runs);
  }

  /** A blank line sets a block apart, except where its list item or quote has only begun. */
  #separate(): void {
    this.endLine();
    const innermost = this.#containers.at(-1);
    if (!innermost || innermost.used) this.#blankBefore = true;
  }

  #text(text: string, style: Style): void {
    if (style.hidden) return;
    if (style.keepsSpace) {
      const [first = "", ...rest] = text.replace(/\r\n?/g, "\n").split("\n");
      if (first) this.#runs.push({ text: first, style });
      for (const line of rest) {
        this.#breakLine();
        if (line) this.#runs.push({ text: line, style });
      }
      return;
    }
    // Only these collapse in a browser. A no-break space is how editors write indentation.
    let collapsed = text.replace(/[ \t\r\n\f]+/g, " ");
    const before = this.#runs.at(-1)?.text;
    if (before === undefined || before.endsWith(" ")) collapsed = collapsed.replace(/^ /, "");
    if (collapsed) this.#runs.push({ text: collapsed, style });
  }

  #breakLine(): void {
    if (this.#runs.some(({ text }) => text.trim())) this.endLine();
    else {
      this.#runs = [];
      this.#blankBefore = true;
    }
  }

  #inside(container: Container, write: () => void): void {
    this.#containers.push(container);
    write();
    this.endLine();
    this.#containers.pop();
  }

  children(element: PastedElement, style: Style): void {
    for (const child of element.children) this.write(child, style);
  }

  write(node: PastedHtmlNode, parent: Style): void {
    if (typeof node === "string") {
      this.#text(node, parent);
      return;
    }
    if (isDropped(node, this.#dropUsuallyHidden)) return;
    const style = styleOf(node, parent);
    const { tag } = node;
    const heading = /^h([1-6])$/.exec(tag)?.[1];
    if (tag === "br") this.#breakLine();
    else if (heading) {
      this.#separate();
      const start = this.lines.length;
      const marker = `${"#".repeat(Number(heading))} `;
      // A heading is one line, so a break inside it starts plain text.
      this.#inside({ first: marker, rest: "", used: false }, () => this.children(node, style));
      if (this.lines.length > start) this.hasFormat = true;
      this.#blankBefore = true;
    } else if (tag === "ul" || tag === "ol") this.#list(node, style);
    else if (tag === "blockquote") {
      this.#separate();
      this.#inside({ first: "> ", rest: "> ", used: false }, () => this.children(node, style));
      this.hasFormat = true;
      this.#blankBefore = true;
    } else if (tag === "pre") this.#code(node);
    else if (tag === "table") this.#table(node, style);
    else if (tag === "hr") {
      this.#separate();
      this.#push("---");
      this.#blankBefore = true;
    } else if (tag === "input") {
      if (node.attribute("type")?.toLowerCase() === "checkbox" && this.#containers.at(-1)) {
        const text = node.attribute("checked") == null ? "[ ] " : "[x] ";
        this.#runs.push({ text, style: PLAIN_STYLE });
      }
    } else if (PARAGRAPH_TAGS.has(tag)) {
      this.#separate();
      this.children(node, style);
      this.#separate();
    } else if (BLOCK_TAGS.has(tag) || tag === "li") {
      this.endLine();
      this.children(node, style);
      this.endLine();
    } else {
      this.children(node, style);
      const { bold, italic, strike, styled } = style;
      if ((bold && !styled.bold) || (italic && !styled.italic) || (strike && !styled.strike)) {
        this.hasFormat = true;
      }
    }
  }

  #list(list: PastedElement, parent: Style): void {
    const nested = this.#containers.length > 0;
    if (nested) {
      this.endLine();
      this.#blankBefore = false;
    } else this.#separate();
    this.hasFormat = true;
    let number = Number.parseInt(list.attribute("start") ?? "", 10);
    if (!(number >= 0 && number < 1e9)) number = 1;
    let container: Container | undefined;
    for (const child of list.children) {
      if (typeof child === "string" && !child.trim()) continue;
      // Google Docs nests a list beside its item instead of inside it.
      if (container === undefined || (typeof child !== "string" && child.tag === "li")) {
        const first = list.tag === "ol" ? `${number++}. ` : "- ";
        if (container) this.#blankBefore = false;
        container = { first, rest: " ".repeat(first.length), used: false };
      }
      this.#inside(container, () => {
        const isItem = typeof child !== "string" && child.tag === "li";
        if (isItem) this.children(child, styleOf(child, parent));
        else this.write(child, parent);
      });
    }
    this.#blankBefore = true;
  }

  #code(pre: PastedElement): void {
    let code = "";
    const collect = (node: PastedHtmlNode): void => {
      if (typeof node === "string") {
        code += node;
        return;
      }
      if (isDropped(node, this.#dropUsuallyHidden)) return;
      const startsLine = node.tag === "div" || node.tag === "p" || node.tag === "tr";
      if (node.tag === "br" || (startsLine && code && !code.endsWith("\n"))) code += "\n";
      for (const child of node.children) collect(child);
    };
    for (const child of pre.children) collect(child);
    code = code
      .replace(/\r\n?/g, "\n")
      .replaceAll("\u00a0", " ")
      .replace(/^\n|\n$/g, "");
    if (!code.trim()) return;
    this.#separate();
    const fence = fenced("`", code, 3);
    this.#push(fence);
    for (const line of code.split("\n")) this.#push(line);
    this.#push(fence);
    this.hasFormat = true;
    this.#blankBefore = true;
  }

  #cell(cell: PastedElement, style: Style): string {
    const writer = new MarkdownWriter(this.#dropUsuallyHidden);
    // A fence cannot go inside a cell, so code there stays inline.
    const inline = (node: PastedHtmlNode): PastedHtmlNode =>
      typeof node === "string"
        ? node
        : {
            ...node,
            tag: node.tag === "pre" ? "code" : node.tag,
            children: node.children.map(inline),
          };
    writer.children(inline(cell) as PastedElement, styleOf(cell, style));
    writer.endLine();
    return writer.finish().split("\n").filter(Boolean).join(" ").replaceAll("|", "\\|");
  }

  #table(table: PastedElement, parent: Style): void {
    const style = styleOf(table, parent);
    const rows = tableRows(table).map((row) => row.children.filter(isCell));
    const hasTable = (node: PastedHtmlNode): boolean =>
      typeof node !== "string" && (node.tag === "table" || node.children.some(hasTable));
    // Layout tables, single cells and code views with a gutter are lines of text, not data.
    const cells = rows.some((row) => row.some((cell) => cell.children.some(hasTable)))
      ? []
      : rows.map((row) => row.map((cell) => this.#cell(cell, style)));
    if (!cells.some((row) => row.filter(Boolean).length > 1)) {
      for (const cell of rows.flat()) {
        this.endLine();
        this.children(cell, styleOf(cell, style));
      }
      this.endLine();
      return;
    }
    this.#separate();
    for (const child of table.children) {
      if (typeof child !== "string" && child.tag === "caption") {
        this.write(child, style);
        this.#separate();
      }
    }
    // A merged cell leaves its other slots empty, so later values stay under their headers.
    const grid: string[][] = rows.map(() => []);
    rows.forEach((row, rowIndex) => {
      let column = 0;
      row.forEach((cell, cellIndex) => {
        while (grid[rowIndex]![column] !== undefined) column += 1;
        for (let down = 0; down < spanOf(cell, "rowspan"); down += 1) {
          for (let across = 0; across < spanOf(cell, "colspan"); across += 1) {
            const target = grid[rowIndex + down];
            if (target) target[column + across] = down + across ? "" : cells[rowIndex]![cellIndex]!;
          }
        }
        column += spanOf(cell, "colspan");
      });
    });
    const width = grid.reduce((widest, row) => Math.max(widest, row.length), 0);
    const line = (row: ReadonlyArray<string | undefined>) =>
      `| ${Array.from({ length: width }, (_, column) => row[column] ?? "").join(" | ")} |`;
    grid.forEach((row, index) => {
      this.#push(line(row));
      if (index === 0) this.#push(line(Array.from({ length: width }, () => "---")));
    });
    this.hasFormat = true;
    this.#blankBefore = true;
  }

  finish(): string {
    const runs = this.lines.flatMap((line) => (typeof line.runs === "string" ? [] : line.runs));
    const visible = runs.filter(({ text }) => text.trim());
    // Browsers put the page's own styles on a span around the whole copy.
    const ignored = new Set(
      MARKS.map(([mark]) => mark).filter((mark) =>
        visible.every(({ style }) => style.styled[mark]),
      ),
    );
    for (const { style } of visible) {
      if (style.href) this.hasLink = true;
      if (style.code || MARKS.some(([mark]) => style.styled[mark] && !ignored.has(mark))) {
        this.hasFormat = true;
      }
    }
    return this.lines
      .map(({ prefix, runs: content }) => {
        const text = typeof content === "string" ? content : writeRuns(content, ignored);
        // After a marker, indentation would change what the line is.
        const body = typeof content !== "string" && prefix ? text.trimStart() : text;
        return `${prefix}${body.replaceAll("\u00a0", " ")}`.trimEnd();
      })
      .join("\n");
  }
}

function convert(root: PastedHtmlNode, linksAlone: boolean, dropUsuallyHidden: boolean) {
  const writer = new MarkdownWriter(dropUsuallyHidden);
  writer.write(root, PLAIN_STYLE);
  writer.endLine();
  const markdown = writer.finish();
  return writer.hasFormat || (linksAlone && writer.hasLink) ? markdown : null;
}

/**
 * Clipboard HTML as Markdown, or null to paste the plain text: when there is no formatting to keep,
 * when the plain text differs (a copied Markdown message already carries its markers), or when it
 * holds an API key, which composers find line by line. Text keeps its characters as copied.
 */
export function pastedHtmlToMarkdown(input: {
  readonly plain: string;
  readonly html: string;
  readonly parse: (html: string) => PastedHtmlNode | null;
  /** Whether links are formatting enough; web restores those on the plain text instead. */
  readonly linksAlone: boolean;
}): string | null {
  const { plain, html, linksAlone } = input;
  if (!plain.trim()) return null;
  if (!FORMAT_TAG.test(html) && !FORMAT_STYLE.test(html) && !(linksAlone && LINK_TAG.test(html))) {
    return null;
  }
  if (detectPastedSecrets(plain)) return null;
  const root = input.parse(html);
  if (root === null) return null;
  // Editors copy a single identifier or command as a <pre>; a fence around it would be noise.
  if (!plain.trim().includes("\n") && /<pre[\s>]/i.test(html)) return null;
  for (const dropUsuallyHidden of [false, true]) {
    if (describesSameText(root, plain, dropUsuallyHidden)) {
      return convert(root, linksAlone, dropUsuallyHidden);
    }
  }
  return null;
}
