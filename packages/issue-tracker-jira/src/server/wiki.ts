/**
 * Jira Data Center's text (wiki markup) to and from the markdown every client edits. Data Center
 * has no ADF: a description or comment body is a string in this notation.
 */
import {
  ATTACHMENT,
  type AdfNode,
  codeSpan,
  escape as escapeMarkdown,
  escapeLineStarts,
  fence,
  markdownToAdf,
} from "./adf.ts";

// The lookarounds keep the inline `{{code}}` from opening a block.
const CODE = /(?<!\{)\{(code|noformat)(?::([^}\n]*))?\}(?!\})\n?([\s\S]*?)\n?(?<!\{)\{\1\}(?!\})/g;

/** `java`, or `title=Main.java|language=java`. */
function language(params: string | undefined): string {
  const parts = (params ?? "").split("|");
  return (
    parts.find((part) => part.startsWith("language="))?.slice("language=".length) ??
    parts.find((part) => part.length > 0 && !part.includes("=")) ??
    ""
  );
}

// A stock Data Center knows no `mermaid` code language and shows an error for `{code:mermaid}`,
// so a diagram's source sits in an unlabelled block and is recognised by how it starts.
const MERMAID =
  /^\s*(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|journey|gitGraph|mindmap|timeline)\b/;

const INLINE = new RegExp(
  [
    String.raw`(?<!\\)\{\{(?<code>.+?)\}\}`,
    String.raw`(?<!\\)\[~(?<mention>[^\]\n]+)\]`,
    String.raw`(?<!\\)\[(?:(?<label>[^\]|\n]+)\|)?(?<href>(?:https?:\/\/|mailto:)[^\]|\s]+)(?:\|[^\]\n]*)?\]`,
    String.raw`(?<!\\)!(?<image>[^\s!|][^!|\n]*)(?:\|[^!\n]*)?!`,
    String.raw`(?<!\\)\{color(?::[^}\n]*)?\}`,
    // A forced line break, with the spaces people put around it.
    String.raw`[ \t]*(?<!\\)(?<forced>\\\\)(?!\\)[ \t]*`,
    // The braced form marks part of a word, where the bare one would not.
    String.raw`(?<!\\)\{\*\}(?<strongIn>.+?)\{\*\}`,
    String.raw`(?<!\\)\{_\}(?<emIn>.+?)\{_\}`,
    String.raw`(?<!\\)\{-\}(?<strikeIn>.+?)\{-\}`,
    String.raw`(?<![\p{L}\p{N}\\])\*(?<strong>\S(?:[^*\n]*\S)?)\*(?![\p{L}\p{N}])`,
    String.raw`(?<![\p{L}\p{N}\\_])_(?<em>\S(?:[^_\n]*\S)?)_(?![\p{L}\p{N}_])`,
    String.raw`(?<![\p{L}\p{N}\\-])-(?<strike>[^\s-](?:[^-\n]*[^\s-])?)-(?![\p{L}\p{N}-])`,
    String.raw`(?<!\\)\?\?(?<cite>.+?)\?\?`,
  ].join("|"),
  "gu",
);

/** Text Jira shows as written: its own escapes come off, and markdown's go on. */
const literal = (text: string) => escapeMarkdown(text.replace(/\\([^\p{L}\p{N}\s\\|])/gu, "$1"));

function inline(text: string): string {
  let out = "";
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    out += literal(text.slice(at, match.index));
    at = match.index + match[0].length;
    const found = match.groups ?? {};
    const strong = found["strong"] ?? found["strongIn"];
    const em = found["em"] ?? found["emIn"] ?? found["cite"];
    const strike = found["strike"] ?? found["strikeIn"];
    if (found["code"] !== undefined) out += codeSpan(found["code"]);
    else if (found["mention"] !== undefined) out += `@${literal(found["mention"])}`;
    else if (found["href"] !== undefined) {
      out +=
        found["label"] === undefined
          ? `<${found["href"]}>`
          : `[${inline(found["label"])}](${found["href"]})`;
    } else if (found["image"] !== undefined) out += ATTACHMENT;
    else if (found["forced"] !== undefined) out += "\\\n";
    else if (strong !== undefined) out += `**${inline(strong)}**`;
    else if (em !== undefined) out += `*${inline(em)}*`;
    else if (strike !== undefined) out += `~~${inline(strike)}~~`;
    // Otherwise a color tag; its text stays.
  }
  return out + literal(text.slice(at));
}

/** For a heading or table cell, which markdown ends at the line. */
const inlineOneLine = (text: string) => inline(text).replaceAll("\\\n", " ");

const row = (cells: ReadonlyArray<string>) => `| ${cells.map((cell) => cell.trim()).join(" | ")} |`;

/** Everything outside a code block, a line at a time as wiki markup is written. */
function prose(text: string): string {
  const out: string[] = [];
  let previous = "other" as "text" | "table" | "other";
  let quoted = false;
  const emit = (line: string, kind: typeof previous) => {
    // Jira breaks the line where the text does; markdown would run the two together.
    if (kind === "text" && previous === "text") out[out.length - 1] += "\\";
    // A forced break leaves a line of its own, which belongs to the same quote.
    for (const part of line.split("\n")) out.push(quoted ? `> ${part}`.trimEnd() : part);
    previous = kind;
  };
  const lines = text
    .replace(/\n?\{quote\}\n?/g, "\n{quote}\n")
    .replace(/\{panel(?::[^}\n]*)?\}/g, "\n")
    .split("\n");
  for (const raw of lines) {
    // A break that ends the line is the line's own end.
    const line = raw.trimEnd().replace(/\s*(?<!\\)\\\\$/u, "");
    if (line.trim() === "{quote}") {
      quoted = !quoted;
      previous = "other";
      continue;
    }
    const heading = /^h([1-6])\.\s+(.*)$/u.exec(line);
    const quote = /^bq\.\s+(.*)$/u.exec(line);
    const item = /^\s*([*#]+|-)\s+(.*)$/u.exec(line);
    if (line.trim().length === 0) emit("", "other");
    else if (heading !== null)
      emit(`${"#".repeat(Number(heading[1]))} ${inlineOneLine(heading[2]!)}`, "other");
    else if (quote !== null) emit(`> ${inline(quote[1]!)}`, "other");
    else if (/^-{4,}$/u.test(line.trim())) emit("---", "other");
    else if (item !== null) {
      const marker = item[1]!;
      const depth = Array.from(marker.slice(0, -1), (mark) => (mark === "#" ? "   " : "  ")).join(
        "",
      );
      emit(`${depth}${marker.endsWith("#") ? "1." : "-"} ${inline(item[2]!)}`, "other");
    } else if (line.startsWith("|")) {
      const header = line.startsWith("||");
      // Inline first: a link's `[text|url]` would otherwise split as two cells.
      const cells = inlineOneLine(line)
        .replace(header ? /^\|\||\|\|$/g : /^\||\|$/g, "")
        .split(header ? "||" : "|");
      if (previous !== "table") {
        // Markdown has no table without a header row.
        if (!header) emit(row(cells.map(() => "")), "table");
        if (header) emit(row(cells), "table");
        emit(row(cells.map(() => "---")), "table");
        if (!header) emit(row(cells), "table");
      } else emit(row(cells), "table");
    } else emit(escapeLineStarts(inline(line)), "text");
  }
  return out.join("\n");
}

/** Markdown for a Data Center description or comment body. */
export function wikiToMarkdown(wiki: string): string {
  const parts: string[] = [];
  let at = 0;
  for (const match of wiki.replaceAll("\r\n", "\n").matchAll(CODE)) {
    parts.push(prose(match.input.slice(at, match.index)));
    const code = match[3] ?? "";
    const ticks = fence(code, 3);
    parts.push(
      `\n\n${ticks}${(match[1] === "code" && language(match[2])) || (MERMAID.test(code) ? "mermaid" : "")}\n${code}\n${ticks}\n\n`,
    );
    at = match.index + match[0].length;
  }
  parts.push(prose(wiki.replaceAll("\r\n", "\n").slice(at)));
  return parts
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * What `markdownToWiki` cannot write back: macros, mentions, attachments, images, and the
 * underline, superscript and subscript markdown has no word for.
 */
export function hasUnwritableWiki(wiki: unknown): boolean {
  if (typeof wiki !== "string") return false;
  const text = wiki.replace(CODE, "").replace(/\{\{.+?\}\}/g, "");
  return (
    /(?<!\\)\{(?!quote\})[a-z][\w-]*[:}]/iu.test(text) ||
    /\[[~^]/u.test(text) ||
    /(?<!\\)![^\s!|][^!|\n]*(?:\|[^!\n]*)?!/u.test(text) ||
    /(?<![\p{L}\p{N}\\])\+[^\s+](?:[^+\n]*[^\s+])?\+(?![\p{L}\p{N}])/u.test(text) ||
    /(?<!\\)\^[^\s^][^^\n]*\^|(?<!\\)~[^\s~][^~\n]*~/u.test(text)
  );
}

/**
 * What Jira would read as markup in plain text: macro and link brackets, sub- and superscript
 * anywhere, and emphasis, strike, underline and image marks where they could open or close.
 */
const escape = (text: string) =>
  text.replace(
    /[{}[\]|^~]|(?<![\p{L}\p{N}])[*_]|[*_](?![\p{L}\p{N}])|(?<![\p{L}\p{N}])[-+!](?=\S)|(?<=\S)[-+](?![\p{L}\p{N}])/gu,
    "\\$&",
  );

const isWordEdge = (text: string | undefined, end: "first" | "last") =>
  /[\p{L}\p{N}]/u.test((end === "first" ? text?.at(0) : text?.at(-1)) ?? "");

/** `inWord`: the marks touch a letter or digit, where Jira reads only their braced form. */
function toInline(node: AdfNode, inWord = false): string {
  if (node.type === "hardBreak") return "\n";
  if (node.type !== "text") return inlines(node);
  const marks = node.marks ?? [];
  // Jira breaks a line at every newline; markdown's soft ones are only spaces.
  const raw = (node.text ?? "").replaceAll("\n", " ");
  const href = marks.find((mark) => mark.type === "link")?.attrs?.["href"];
  const link = (text: string) =>
    typeof href !== "string" ? text : raw === href ? `[${href}]` : `[${text}|${href}]`;
  if (marks.some((mark) => mark.type === "code")) return link(`{{${raw}}}`);
  // A delimiter beside whitespace does not close, so edge spaces stay outside the marks.
  const [, before = "", core = "", after = ""] = /^(\s*)(.*?)(\s*)$/su.exec(raw) ?? [];
  if (core.length === 0) return raw;
  let text = escape(core);
  const wrap = (mark: string) => (inWord ? `{${mark}}${text}{${mark}}` : `${mark}${text}${mark}`);
  for (const mark of marks) {
    if (mark.type === "strong") text = wrap("*");
    else if (mark.type === "em") text = wrap("_");
    else if (mark.type === "strike") text = wrap("-");
  }
  return `${before}${link(text)}${after}`;
}

const inlines = (node: AdfNode): string =>
  (node.content ?? [])
    .map((child, index, all) =>
      toInline(
        child,
        (isWordEdge(all[index - 1]?.text, "last") && !/^\s/u.test(child.text ?? "")) ||
          (isWordEdge(all[index + 1]?.text, "first") && !/\s$/u.test(child.text ?? "")),
      ),
    )
    .join("");
/** For a heading, list item or table cell, which wiki markup ends at the line. */
const oneLine = (node: AdfNode) => inlines(node).replaceAll("\n", " \\\\ ");

function toBlock(node: AdfNode, markers = ""): string {
  switch (node.type) {
    case "paragraph":
      return inlines(node);
    case "heading":
      return `h${Number(node.attrs?.["level"]) || 1}. ${oneLine(node)}`;
    case "bulletList":
    case "orderedList": {
      const marker = markers + (node.type === "orderedList" ? "#" : "*");
      return (node.content ?? [])
        .map((item) => {
          const [first, ...rest] = item.content ?? [];
          const lead = first?.type === "paragraph" ? oneLine(first) : "";
          const more = (first?.type === "paragraph" ? rest : (item.content ?? [])).map((child) =>
            toBlock(child, marker),
          );
          return [`${marker} ${lead}`.trimEnd(), ...more].join("\n");
        })
        .join("\n");
    }
    case "taskList":
      return (node.content ?? [])
        .map((item) => `* \\[${item.attrs?.["state"] === "DONE" ? "x" : " "}\\] ${oneLine(item)}`)
        .join("\n");
    case "codeBlock": {
      const lang = node.attrs?.["language"];
      const code = (node.content ?? []).map((child) => child.text ?? "").join("");
      return `{code${typeof lang === "string" && lang && lang !== "mermaid" ? `:${lang}` : ""}}\n${code}\n{code}`;
    }
    case "blockquote":
      return `{quote}\n${toBlocks(node.content ?? [])}\n{quote}`;
    case "rule":
      return "----";
    case "table":
      return (node.content ?? [])
        .map((cells) => {
          const bar = cells.content?.[0]?.type === "tableHeader" ? "||" : "|";
          const texts = (cells.content ?? []).map(
            (cell) => (cell.content ?? []).map(oneLine).join(" ") || " ",
          );
          return `${bar}${texts.join(bar)}${bar}`;
        })
        .join("\n");
    default:
      return toBlocks(node.content ?? []);
  }
}

const toBlocks = (nodes: ReadonlyArray<AdfNode>) =>
  nodes
    .map((node) => toBlock(node))
    .filter((text) => text.length > 0)
    .join("\n\n");

/** Reuses the markdown reading ADF is written from, so both sites accept the same markdown. */
export function markdownToWiki(markdown: string): string {
  return toBlocks(markdownToAdf(markdown).content ?? []);
}
