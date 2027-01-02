/**
 * Jira Data Center's wiki markup to and from the Markdown the rest of T3 Code reads and writes.
 * Macros Markdown has no form for, such as `{panel}`, stay in the text as they are, both ways.
 */
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { inlineReferences, type Mdast } from "./adf.ts";

// Unicode noncharacters stand in for text a later rule must not read; no real text holds them.
const RESERVED = /[\uFDD0-\uFDEF]/g;
const HOLD = "\uFDD0";
const BLOCK = "\uFDD1";
const STRONG = "\uFDD2";
const STRIKE = "\uFDD3";

const clean = (text: string) => text.replace(/\r\n?/g, "\n").replace(RESERVED, "");

/** What a backslash makes literal in Jira; Markdown escapes the same characters the same way. */
const LITERALS = "*_-+~^#!?{}[]|\\";
const ESCAPED = /\\([*_\-+~^#!?{}[\]|\\])/g;
const ENTITY = /(?<!\\)&(?=(?:#\d+|#x[\da-f]+|[a-z]+\d*);)/gi;

/** Before a macro tag, an odd run of backslashes makes it literal. An even run is line breaks. */
const LIVE = String.raw`(?<=(?<!\\)(?:\\\\)*)`;
const BLOCK_WIKI = new RegExp(
  String.raw`(?<!\{)${LIVE}\{(code|noformat)(?::([^}]*))?\}\n?([\s\S]*?)\n?${LIVE}\{\1\}`,
  "g",
);
const QUOTE_WIKI = new RegExp(String.raw`${LIVE}\{quote\}([\s\S]*?)${LIVE}\{quote\}`, "g");
const CODE_END = new RegExp(String.raw`${LIVE}\{code\}`);
const NOFORMAT_END = new RegExp(String.raw`${LIVE}\{noformat\}`);
const CODE_WIKI = /(?<!\\)\{\{([^\n]+?)\}\}(?!\})/g;
const LINK_WIKI = /\[([^\]|\n]+)\|((?:https?:\/\/|mailto:)[^\]|\s]+)\]/g;
const URL_WIKI = /\[((?:https?:\/\/|mailto:)[^\]|\s]+)\]/g;
const IMAGE_WIKI = /!(https?:\/\/[^\s!|]+)!/g;
/** Macro tags, mentions and attachments: Jira's own names, which may hold `_` or `*`. */
const NAMES_WIKI = /\{[a-z][^{}\n]*\}|\[[~^][^\]\n]+\]|![^\s!|][^!\n]*\.\w+(?:\|[^!\n]*)?!/gi;
const URL_TEXT = /https?:\/\/[^\s\]|)>\uFDD0]+/g;
const BOLD_WIKI = /(?<![\p{L}\p{N}*])\*(?=[^\s*])([^*\n]+?)(?<=\S)\*(?![\p{L}\p{N}*])/gu;
const ITALIC_WIKI = /(?<![\p{L}\p{N}_])_(?=[^\s_])([^_\n]+?)(?<=\S)_(?![\p{L}\p{N}_])/gu;
const STRIKE_WIKI = /(?<![\p{L}\p{N}-])-(?=[^\s-])([^-\n]+?)(?<=\S)-(?![\p{L}\p{N}-])/gu;

/** The languages Jira 8.21 highlights. It prints an error above a block that names another. */
const LANGUAGES = new Set(
  "actionscript ada applescript bash c c# c++ cpp css erlang go groovy haskell html java javascript js json lua none objc perl php python r ruby scala sh sql swift visualbasic xml yaml".split(
    " ",
  ),
);

/** `{code:java|title=A.java}` and `{code:title=A.java|language=java}` both name Java. */
function codeLanguage(parameters: string | undefined): string {
  const parts = (parameters ?? "").split("|").map((part) => part.trim());
  const named = parts.find((part) => part.startsWith("language="));
  if (named !== undefined) return named.slice("language=".length);
  return parts[0] === undefined || parts[0].includes("=") ? "" : parts[0];
}

/** Backticks one longer than the longest run in `text`, so `text` cannot close them. */
const ticksAround = (text: string, least: number) =>
  "`".repeat(Math.max(least, ...[...text.matchAll(/`+/g)].map(([run]) => run.length + 1)));

function codeSpan(code: string): string {
  const ticks = ticksAround(code, 1);
  // Markdown strips one space from each end of a span when both ends have one.
  const pad = /^`|`$|^ .*[^ ].* $/.test(code) ? " " : "";
  return `${ticks}${pad}${code}${pad}${ticks}`;
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"' };

/** Jira reads escapes and entities inside `{{ }}`, where a Markdown code span reads neither. */
const fromMonospace = (code: string) =>
  code
    // Jira's visual editor writes `{{{}code{}}}`, the inner pairs being nothing.
    .replace(/^\{\}(.+)\{\}$/, "$1")
    .replace(
      /\\([*_\-+~^#!?{}[\]|\\])|&(?:#(\d{1,6})|(amp|lt|gt|quot));/g,
      (_, literal?: string, point?: string, name?: string) =>
        literal ?? (point === undefined ? NAMED[name!]! : String.fromCodePoint(Number(point))),
    );

const toMonospace = (code: string) =>
  code
    .replace(ENTITY, "&amp;")
    .replace(/\\(?=[*_\-+~^#!?{}[\]|\\])/g, "&#92;")
    .replace(/[{}]/g, (brace) => `&#${brace.charCodeAt(0)};`)
    .replace(
      /(?<![\p{L}\p{N}])[*_+~^-](?=\S)|(?<=\S)[*_+~^-](?![\p{L}\p{N}])|[[\]]/gu,
      (mark) => `\\${mark}`,
    );

const indented = (text: string, prefix: string) =>
  text
    .split("\n")
    .map((line) => (line === "" ? prefix.trimEnd() : prefix + line))
    .join("\n");

const destination = (url: string) => url.replace(/[\\()]/g, "\\$&");

/** Escapes what Markdown would read as the start of a list, heading, quote or underline. */
const escapeLineStart = (text: string) =>
  text
    .replace(/^(?:#{1,6}(?=\s|$)|[-+](?=\s|$)|-+(?=\s*$)|=+(?=\s*$)|>)/, "\\$&")
    .replace(/^(\d{1,9})([.)])(?=\s|$)/, "$1\\$2");

type Kind = "blank" | "text" | "item" | "quote" | "table" | "rule" | "code";

export function wikiToMarkdown(wiki: string): string {
  const held: string[] = [];
  const hold = (text: string) => `${HOLD}${held.push(text) - 1}${HOLD}`;
  // Held text may contain tokens held before it.
  const release = (text: string): string =>
    text.replace(/\uFDD0(\d+)\uFDD0/g, (_, index: string) => release(held[Number(index)]!));

  const holdInlines = (text: string): string =>
    text
      .replace(CODE_WIKI, (_, code: string) => hold(codeSpan(fromMonospace(code))))
      .replace(ESCAPED, hold)
      .replace(LINK_WIKI, (_, label: string, url: string) =>
        hold(`[${inline(label)}](${destination(release(url))})`),
      )
      .replace(URL_WIKI, (_, url: string) => hold(`<${url}>`))
      .replace(IMAGE_WIKI, (_, url: string) => hold(`![](${destination(release(url))})`))
      .replace(NAMES_WIKI, hold)
      .replace(URL_TEXT, hold);
  const emphasize = (text: string): string =>
    text
      .replace(/\{([*_-])\}(?=\S)(.+?)(?<=\S)\{\1\}/g, (_, sign: string, inner: string) => {
        // Inside a word Markdown takes `*` for italics, not `_`.
        const mark = sign === "*" ? STRONG : sign === "-" ? STRIKE : hold("*");
        return `${mark}${inner}${mark}`;
      })
      .replace(BOLD_WIKI, `${STRONG}$1${STRONG}`)
      .replace(STRIKE_WIKI, `${STRIKE}$1${STRIKE}`)
      .replace(ITALIC_WIKI, (_, inner: string) => `${hold("_")}${inner}${hold("_")}`)
      // What is left is literal in Jira, so Markdown must not pair it up.
      .replace(
        /`|<(?=[a-z/!?\uFDD0])|~~|\*(?=\S)|(?<=\S)\*|(?<![\p{L}\p{N}])_(?=\S)|(?<=\S)_(?![\p{L}\p{N}])|\](?=[(:])/giu,
        (literal) => literal.replace(/./g, "\\$&"),
      )
      .replaceAll(STRONG, "**")
      .replaceAll(STRIKE, "~~");
  const inline = (text: string) =>
    // Markup does not reach from one table cell into the next.
    text.startsWith("|")
      ? holdInlines(text).split("|").map(emphasize).join("|")
      : emphasize(holdInlines(text));

  /** A header row and plain rows of its width. Any other table keeps its Jira form. */
  const table = (rows: ReadonlyArray<string>): string | null => {
    const cells = rows.map((row, index) => {
      const edge = index === 0 ? "||" : "|";
      const text = holdInlines(row.trim());
      return text.length > edge.length * 2 && text.startsWith(edge) && text.endsWith(edge)
        ? text.slice(edge.length, -edge.length).split(edge)
        : [];
    });
    const width = cells[0]!.length;
    if (width === 0 || cells.some((row) => row.length !== width)) return null;
    if (cells.flat().some((cell) => cell === "" || cell.includes("|"))) return null;
    const line = (row: ReadonlyArray<string>) => `| ${row.join(" | ")} |`;
    const [head, ...body] = cells.map((row) =>
      line(row.map((cell) => release(emphasize(cell.trim())).replace(/(?<!\\)\|/g, "\\|"))),
    );
    return [head, line(Array<string>(width).fill("---")), ...body].join("\n");
  };

  const blocks: Array<{ readonly kind: Kind; readonly markdown: string }> = [];
  /** Jira draws a macro as a block even mid-line; a Markdown block needs lines of its own. */
  const block = (kind: Kind, markdown: string, macro: string, at: number, all: string) => {
    const end = all.indexOf("\n", at + macro.length);
    const before = all.slice(all.lastIndexOf("\n", at - 1) + 1, at).trim() === "" ? "" : "\n";
    const after =
      all.slice(at + macro.length, end === -1 ? undefined : end).trim() === "" ? "" : "\n";
    return `${before}${BLOCK}${blocks.push({ kind, markdown }) - 1}${BLOCK}${after}`;
  };

  const convert = (text: string): string => {
    const out: string[] = [];
    const lines = text.split("\n");
    let last: Kind = "blank";
    let depth = 0;
    // Until a blank line, what follows a list item belongs to it.
    let inset = "";
    const put = (kind: Kind, markdown: string) => {
      const apart =
        kind === "table" || kind === "rule"
          ? last !== "blank"
          : last === "text"
            ? // An empty item under text would underline it as a heading.
              /^\s*- $/.test(markdown)
            : (last === "quote" || last === "table") && (kind === "text" || kind === last);
      if (apart) out.push("");
      if (last === "blank" && kind !== "item") depth = 0;
      out.push(kind === "item" ? markdown : indented(markdown, inset));
      last = kind;
    };
    const prose = (content: string): readonly [Kind, string] => {
      const heading = /^h([1-6])\.\s+(.*)$/.exec(content);
      if (heading !== null) {
        const title = inline(heading[2]!).replace(/#+$/, "\\$&");
        return ["code", `${"#".repeat(Number(heading[1]))} ${title}`];
      }
      const quote = /^bq\.\s+(.*)$/.exec(content);
      return quote === null
        ? ["text", escapeLineStart(inline(content))]
        : ["quote", `> ${escapeLineStart(inline(quote[1]!))}`];
    };
    for (let at = 0; at < lines.length; at += 1) {
      const line = lines[at]!.trimStart();
      if (line === "") {
        out.push("");
        last = "blank";
        inset = "";
        continue;
      }
      const macro = /^\uFDD1(\d+)\uFDD1\s*$/.exec(line);
      if (macro !== null) {
        const { kind, markdown } = blocks[Number(macro[1])]!;
        put(kind, markdown);
        continue;
      }
      if (/^-{4,}\s*$/.test(line)) {
        put("rule", "---");
        continue;
      }
      const item = /^([*#]+|-)\s+(.*)$/.exec(line);
      if (item !== null) {
        const marker = item[1]!.endsWith("#") ? "1. " : "- ";
        depth = Math.min(item[1]!.length, depth + 1);
        const lead = "   ".repeat(depth - 1);
        inset = lead + " ".repeat(marker.length);
        put("item", release(`${lead}${marker}${prose(item[2]!.trimEnd())[1]}`));
        continue;
      }
      if (line.startsWith("||")) {
        let end = at + 1;
        while (end < lines.length && lines[end]!.trimStart().startsWith("|")) end += 1;
        const markdown = table(lines.slice(at, end));
        if (markdown !== null) {
          put("table", markdown);
          at = end - 1;
          continue;
        }
      }
      const [kind, markdown] = prose(line.trimEnd());
      put(kind, release(markdown));
    }
    return out.join("\n");
  };

  return convert(
    clean(wiki)
      .replace(
        BLOCK_WIKI,
        (
          macro,
          name: string,
          parameters: string | undefined,
          code: string,
          at: number,
          all: string,
        ) => {
          const fence = ticksAround(code, 3);
          const language = name === "code" ? codeLanguage(parameters) : "";
          return block("code", `${fence}${language}\n${code}\n${fence}`, macro, at, all);
        },
      )
      .replace(QUOTE_WIKI, (macro, inner: string, at: number, all: string) =>
        block("quote", indented(convert(inner.trim()), "> "), macro, at, all),
      ),
  );
}

// One tilde each side is Jira's subscript, not a strikethrough.
const parser = unified().use(remarkParse).use(remarkGfm, { singleTilde: false });

interface Place {
  /** The list markers open around a block. */
  readonly markers: string;
  readonly quoted: boolean;
  readonly cell: boolean;
  readonly label: boolean;
}

/** Null when a code block quotes both `{code}` and `{noformat}`: Jira has no third macro for it. */
export function markdownToWiki(markdown: string): string | null {
  // An escape or entity means the same in Jira, so each passes the parser unread and comes out whole.
  const token = (character: string) =>
    String.fromCharCode(0xfdd0 + (character === "&" ? 31 : LITERALS.indexOf(character)));
  const source = clean(markdown)
    .replace(ENTITY, token)
    .replace(ESCAPED, (_, character: string) => token(character));
  const untoken = (text: string, escape: string) =>
    text.replace(RESERVED, (held) => {
      const index = held.charCodeAt(0) - 0xfdd0;
      return index === 31 ? "&" : `${escape}${LITERALS[index]}`;
    });
  const raw = (text: string) => untoken(text, "\\");
  const PIPE = new RegExp(`[|${token("|")}]`, "g");
  let representable = true;

  const codeMacro = (code: string, language: string): string => {
    // `{code}` inside would close the macro, and only `{noformat}` can show it.
    const macro = CODE_END.test(code) ? "noformat" : "code";
    if (macro === "noformat" && NOFORMAT_END.test(code)) representable = false;
    const named = macro === "code" && LANGUAGES.has(language.toLowerCase());
    return `{${macro}${named ? `:${language}` : ""}}\n${code}\n{${macro}}`;
  };

  const inlines = (nodes: ReadonlyArray<Mdast> | undefined, place: Place): string => {
    let out = "";
    (nodes ?? []).forEach((node, index, all) => {
      const next = all[index + 1];
      const glued =
        /[\p{L}\p{N}]$/u.test(out) ||
        (next?.type === "text" && /^[\p{L}\p{N}]/u.test(next.value ?? ""));
      out += inline(node, place, glued);
    });
    return out;
  };

  const inline = (node: Mdast, place: Place, glued: boolean): string => {
    // Jira ends inline markup at the end of the line.
    const within = (inner: Place) => inlines(node.children, inner).replace(/\s*\n\s*/g, " ");
    const marked = (sign: string) => {
      const mark = glued ? `{${sign}}` : sign;
      // A bare URL would take the closing mark as its last character.
      return `${mark}${within(place).replace(/(?<![[|!])https?:\/\/[^\s|\]}]+$/, "[$&]")}${mark}`;
    };
    const target = untoken(node.url ?? "", "").replace(/[\s|\]]/g, encodeURIComponent);
    const piped = (text: string) =>
      place.cell || place.label ? text.replace(PIPE, "&#124;") : text;
    switch (node.type) {
      case "text": {
        const text = piped((node.value ?? "").replace(ENTITY, "&amp;"));
        return raw(place.label ? text.replace(/[[\]]/g, "\\$&") : text);
      }
      case "inlineCode": {
        const value = (node.value ?? "").replaceAll("\n", " ");
        const code = raw(place.cell ? value.replaceAll(token("|"), "|") : value);
        return `{{${piped(toMonospace(code))}}}`;
      }
      case "strong":
        return marked("*");
      case "emphasis":
        return marked("_");
      case "delete":
        return marked("-");
      case "break":
        return "\n";
      case "image":
        return `!${target.replaceAll("!", "%21")}!`;
      case "link": {
        const opener = source[node.position?.start.offset ?? -1];
        // GFM links a bare address by itself, and so does Jira.
        if (opener !== "[" && opener !== "<") return within(place);
        const label = opener === "<" ? "" : within({ ...place, label: true });
        return label === "" ? `[${target}]` : `[${label}|${target}]`;
      }
      default:
        return node.children === undefined ? verbatim(node) : inlines(node.children, place);
    }
  };

  const verbatim = (node: Mdast) =>
    raw(node.value ?? source.slice(node.position?.start.offset ?? 0, node.position?.end.offset));

  const block = (node: Mdast, place: Place): string => {
    switch (node.type) {
      case "paragraph":
        return inlines(node.children, place);
      case "heading":
        return `h${node.depth ?? 1}. ${inlines(node.children, place)}`;
      case "code":
        return codeMacro(raw(node.value ?? ""), raw(node.lang ?? ""));
      case "thematicBreak":
        return "----";
      case "definition":
        return "";
      case "blockquote": {
        const text = stack(node.children, { ...place, markers: "", quoted: true });
        if (place.quoted) return text;
        const line = node.children?.length === 1 && node.children[0]!.type === "paragraph";
        return line && !text.includes("\n") ? `bq. ${text}` : `{quote}\n${text}\n{quote}`;
      }
      case "list":
        return (node.children ?? [])
          .map((item) => {
            const markers = place.markers + (node.ordered ? "#" : "*");
            const box = item.checked == null ? "" : item.checked ? "[x] " : "[ ] ";
            // A blank line would end the list, and restart its numbering.
            const body = (item.children ?? [])
              .map((child) => block(child, { ...place, markers }))
              .join("\n");
            return item.children?.[0]?.type === "list" ? body : `${markers} ${box}${body}`;
          })
          .join("\n");
      case "table": {
        const [head, ...body] = (node.children ?? []).map((row) =>
          (row.children ?? []).map((cell) => inlines(cell.children, { ...place, cell: true })),
        );
        const line = (cells: ReadonlyArray<string>, edge: string) =>
          // An empty cell needs a space, or its edges read as a header's.
          `${edge}${head!.map((_, index) => cells[index] || " ").join(edge)}${edge}`;
        return [line(head ?? [], "||"), ...body.map((cells) => line(cells, "|"))].join("\n");
      }
      default:
        return verbatim(node);
    }
  };

  /** Blocks as far apart as the Markdown has them. */
  const stack = (nodes: ReadonlyArray<Mdast> | undefined, place: Place): string => {
    let out = "";
    let line = 0;
    for (const node of nodes ?? []) {
      const text = block(node, place);
      if (text === "") continue;
      if (out !== "") out += "\n".repeat(Math.max(1, (node.position?.start.line ?? 0) - line));
      out += text;
      line = node.position?.end.line ?? 0;
    }
    return out;
  };

  const root = inlineReferences(parser.parse(source) as Mdast);
  const wiki = stack(root.children, { markers: "", quoted: false, cell: false, label: false });
  return representable ? wiki : null;
}

/** Wiki text with every spelling Jira draws alike written one way. */
const canonical = (wiki: string) =>
  wiki
    .replace(BLOCK_WIKI, "{code}$3{code}")
    .replace(/^\s*bq\.\s+(.*)$/gm, "{quote}$1{quote}")
    // Only the last marker of a nested item names its kind.
    .replace(/^\s*([*#]*)([*#]|-)(?=\s)/gm, (_, outer: string, own: string) =>
      "*".repeat(outer.length).concat(own === "#" ? "#" : "*"),
    )
    .replace(/^\s*-{4,}\s*$/gm, "----")
    .replace(/\{([*_-])\}/g, "$1")
    .replace(CODE_WIKI, (_, code: string) => `{{${fromMonospace(code)}}}`)
    .replace(/&#(\d{1,6});/g, (_, point: string) => String.fromCodePoint(Number(point)))
    .replace(ESCAPED, "$1")
    .replace(/\s+/g, "");

/** A pair of literal marks. Unescaped, as in a pasted `**bold:**`, Jira may draw it as formatting. */
const LITERAL_PAIR = /(?<![\p{L}\p{N}])\\([*_])(?=\S)[^\n]*\S\\\1(?![\p{L}\p{N}])/u;

/**
 * Whether saving a description as Markdown would lose part of it: a code block's title, formatting
 * inside `{{ }}`, or anything else that does not come back from Markdown as it was.
 */
export function hasUnwritableWiki(wiki: string): boolean {
  const text = clean(wiki);
  const titled = [...text.matchAll(BLOCK_WIKI)].some(([, macro, parameters]) =>
    (parameters ?? "")
      .split("|")
      .map((part) => part.trim())
      .some(
        (part, index) =>
          part.length > 0 &&
          (macro === "noformat" ||
            !(part.startsWith("language=") || (index === 0 && !part.includes("=")))),
      ),
  );
  if (titled) return true;
  const styled = [...text.replace(BLOCK_WIKI, "").matchAll(CODE_WIKI)].some(([, code]) =>
    [BOLD_WIKI, ITALIC_WIKI, STRIKE_WIKI].some(
      (style) => code!.replace(ESCAPED, "").search(style) !== -1,
    ),
  );
  if (styled) return true;
  const saved = markdownToWiki(wikiToMarkdown(text));
  return (
    saved === null ||
    canonical(saved) !== canonical(text) ||
    (LITERAL_PAIR.test(saved.replace(CODE_WIKI, "")) &&
      !LITERAL_PAIR.test(text.replace(CODE_WIKI, "")))
  );
}
