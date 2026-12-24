/**
 * Jira's wiki markup and the Markdown the rest of T3 Code reads and writes. Covers headings, bold,
 * italic, inline code, code blocks, links, bullet and numbered lists, and block quotes; anything
 * else, such as `{panel}` macros and tables, passes through unchanged.
 */

const HOLD = "\u0000";

/**
 * Swaps matches for tokens that no later rule touches, and puts them back at the end. A held
 * match may contain tokens held before it, so a release expands those too.
 */
function stash() {
  const held: string[] = [];
  const release = (text: string): string =>
    text.replace(new RegExp(`${HOLD}(\\d+)${HOLD}`, "g"), (_, index: string) =>
      release(held[Number(index)]!),
    );
  return { hold: (text: string) => `${HOLD}${held.push(text) - 1}${HOLD}`, release };
}

const URL_TEXT = /https?:\/\/[^\s\]|)>]+/g;
const BOLD_WIKI = /(^|[^\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])/g;
const ITALIC_WIKI = /(^|[^\w])_(?=\S)([^_\n]+?)(?<=\S)_(?![\w])/g;
const ITALIC_MD = /(^|[^\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])/g;

const escapeLinkDestination = (url: string) => url.replace(/[\\()]/g, "\\$&");

const LIST_ITEM_OPEN = /^([ \t]*)([-*+]|\d+[.)])([ \t]+|$)/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

function leadingColumns(line: string): number {
  let cols = 0;
  for (const ch of line) {
    if (ch === " ") cols += 1;
    else if (ch === "\t") cols += 4 - (cols % 4);
    else break;
  }
  return cols;
}

function columnWidthAfter(prefixCols: number, text: string): number {
  let cols = prefixCols;
  for (const ch of text) cols += ch === "\t" ? 4 - (cols % 4) : 1;
  return cols;
}

function stripColumns(line: string, target: number): string {
  let cols = 0;
  let index = 0;
  while (index < line.length && cols < target) {
    const ch = line[index]!;
    if (ch === " ") {
      cols += 1;
      index += 1;
    } else if (ch === "\t") {
      const width = 4 - (cols % 4);
      index += 1;
      if (cols + width > target) return " ".repeat(cols + width - target) + line.slice(index);
      cols += width;
    } else {
      break;
    }
  }
  return line.slice(index);
}

function codeMacro(code: string, language: string): string {
  // `{code}` inside would close the macro, and only `{noformat}` can show it.
  const macro = code.includes("{code}") ? "noformat" : "code";
  const opener = macro === "code" && language !== "" ? `{code:${language}}` : `{${macro}}`;
  return `${opener}\n${code}\n{${macro}}`;
}
// A macro closes with its own name, so a `{noformat}` block may show `{code}`.
const BLOCK_WIKI = /(?<!\{)\{(code|noformat)(?::([^}]*))?\}\n?([\s\S]*?)\n?\{\1\}/g;

/** Backticks one longer than the longest run in `text`, so `text` cannot close them. */
const ticksAround = (text: string, least: number) =>
  "`".repeat(Math.max(least, ...[...text.matchAll(/`+/g)].map(([run]) => run.length + 1)));

/** `{code:java|title=A.java}` and `{code:title=A.java|language=java}` both name Java. */
function codeLanguage(parameters: string | undefined): string {
  const parts = (parameters ?? "").split("|").map((part) => part.trim());
  const named = parts.find((part) => part.startsWith("language="));
  if (named !== undefined) return named.slice("language=".length);
  return parts[0] === undefined || parts[0].includes("=") ? "" : parts[0];
}

/** Whether a code block names more than its language, such as a title, which Markdown drops. */
export function hasUnwritableWiki(wiki: string): boolean {
  return [...wiki.matchAll(BLOCK_WIKI)].some(([, macro, parameters]) =>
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
}

export function wikiToMarkdown(wiki: string): string {
  const { hold, release } = stash();
  // A literal NUL would read as a token, so none survives into the text.
  let text = wiki.replaceAll("\r\n", "\n").replaceAll(HOLD, "");
  // Jira draws a macro as a block even mid-line, and a fence only opens and closes on its own line.
  text = text.replace(
    BLOCK_WIKI,
    (
      block,
      macro: string,
      parameters: string | undefined,
      code: string,
      at: number,
      all: string,
    ) => {
      const fence = ticksAround(code, 3);
      const before = at > 0 && all[at - 1] !== "\n" ? "\n" : "";
      const after = (all[at + block.length] ?? "\n") === "\n" ? "" : "\n";
      return `${before}${hold(`${fence}${macro === "code" ? codeLanguage(parameters) : ""}\n${code}\n${fence}`)}${after}`;
    },
  );
  // Inline code ends on the last `}}` of a run, so `{{f({a: 1})}}` keeps its braces.
  text = text.replace(/\{\{([^\n]+?)\}\}(?!\})/g, (_, code: string) => {
    const ticks = ticksAround(code, 1);
    // Markdown strips one space from each end of a span when both ends have one.
    const pad = /^`|`$|^ .*[^ ].* $/.test(code) ? " " : "";
    return hold(`${ticks}${pad}${code}${pad}${ticks}`);
  });
  text = text.replace(
    /\[([^\]|\n]+)\|(https?:\/\/[^\]\s]+|mailto:[^\]\s]+)\]/g,
    (_, label: string, url: string) =>
      hold(`[${inlineWikiToMarkdown(label)}](${escapeLinkDestination(url)})`),
  );
  text = text.replace(/\[(https?:\/\/[^\]\s]+)\]/g, (_, url) => hold(`<${url}>`));
  text = text.replace(URL_TEXT, hold);
  return release(
    text
      .split("\n")
      .map((line) => {
        const heading = /^h([1-6])\.\s+(.*)$/.exec(line);
        if (heading !== null)
          return `${"#".repeat(Number(heading[1]))} ${inlineWikiToMarkdown(heading[2]!)}`;
        const item = /^([*#]+)\s+(.*)$/.exec(line);
        if (item !== null) {
          const [, markers, content] = item;
          const marker = markers!.endsWith("#") ? "1." : "-";
          return `${"   ".repeat(markers!.length - 1)}${marker} ${inlineWikiToMarkdown(content!)}`;
        }
        const quote = /^bq\.\s+(.*)$/.exec(line);
        if (quote !== null) return `> ${inlineWikiToMarkdown(quote[1]!)}`;
        const literalList =
          /^([ \t]*\d+)([.)])(\s+.*)$/.exec(line) ?? /^([ \t]*)([-*+])(\s+.*)$/.exec(line);
        if (literalList !== null)
          return `${literalList[1]}\\${literalList[2]}${inlineWikiToMarkdown(literalList[3]!)}`;
        return inlineWikiToMarkdown(line);
      })
      .join("\n"),
  );
}

function inlineWikiToMarkdown(text: string): string {
  return text.replace(BOLD_WIKI, "$1**$2**").replace(ITALIC_WIKI, "$1*$2*");
}

export function markdownToWiki(markdown: string): string {
  const { hold, release } = stash();
  let text = markdown.replaceAll("\r\n", "\n").replaceAll(HOLD, "");
  text = holdCodeBlocks(text, hold);
  // A code span closes on a run of backticks as long as its opener; one space each side is padding.
  text = text.replace(/(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g, (_, _ticks, code: string) =>
    hold(`{{${/^ .*[^ ].* $/.test(code) ? code.slice(1, -1) : code}}}`),
  );
  text = holdLinks(text, hold);
  text = text.replace(/<(https?:\/\/[^>\s]+)>/g, (_, url) => hold(`[${url}]`));
  text = text.replace(URL_TEXT, hold);
  const levels: Array<{ indent: number; marker: string }> = [];
  const nest = (indent: number, marker: string) => {
    while (levels.length > 0 && levels.at(-1)!.indent > indent) levels.pop();
    if (levels.length === 0 || levels.at(-1)!.indent < indent) levels.push({ indent, marker });
    else levels[levels.length - 1] = { indent, marker };
    return levels.map((level) => level.marker).join("");
  };
  return release(
    text
      .split("\n")
      .map((line) => {
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        const item = /^([ \t]*)(?:([-*+])|\d+[.)])\s+(.*)$/.exec(line);
        const quote = /^>\s?(.*)$/.exec(line);
        if (item === null && line.trim() !== "") levels.length = 0;
        if (heading !== null) return `h${heading[1]!.length}. ${inlineMarkdownToWiki(heading[2]!)}`;
        if (item !== null) {
          const indent = item[1]!.replaceAll("\t", "  ").length;
          return `${nest(indent, item[2] === undefined ? "#" : "*")} ${inlineMarkdownToWiki(item[3]!)}`;
        }
        if (quote !== null) return `bq. ${inlineMarkdownToWiki(quote[1]!)}`;
        // Keep `\*` escaped so it does not turn into a Jira bullet list.
        const escapedList =
          /^([ \t]*\d+)\\([.)])(\s+.*)$/.exec(line) ?? /^([ \t]*)\\([-+])(\s+.*)$/.exec(line);
        if (escapedList !== null)
          return `${escapedList[1]}${escapedList[2]}${inlineMarkdownToWiki(escapedList[3]!)}`;
        return inlineMarkdownToWiki(line);
      })
      .join("\n"),
  );
}

/**
 * Swaps each fenced or indented Markdown code block for a held `{code}`/`{noformat}` macro.
 * Tracks open list items and paragraph state so indented list continuations stay prose while
 * CommonMark indented code blocks stay verbatim.
 */
function holdCodeBlocks(text: string, hold: (text: string) => string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  const listStack: number[] = [];
  let inParagraph = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trim() === "") {
      inParagraph = false;
      out.push(line);
      continue;
    }

    const cols = leadingColumns(line);
    while (listStack.length > 0 && cols < listStack.at(-1)!) listStack.pop();
    const base = listStack.at(-1) ?? 0;

    if (!inParagraph && cols >= base + 4) {
      const codeIndent = base + 4;
      let end = index + 1;
      while (
        end < lines.length &&
        (lines[end]!.trim() === "" || leadingColumns(lines[end]!) >= codeIndent)
      ) {
        end += 1;
      }
      while (end > index && lines[end - 1]!.trim() === "") end -= 1;
      const code = lines
        .slice(index, end)
        .map((entry) => stripColumns(entry, codeIndent))
        .join("\n");
      out.push(hold(codeMacro(code, "")));
      inParagraph = false;
      index = end - 1;
      continue;
    }

    const open = cols < base + 4 ? /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(line) : null;
    if (open !== null && !(open[2]![0] === "`" && open[3]!.includes("`"))) {
      const [, , fence, info] = open;
      const closer = new RegExp(`^[ \\t]*${fence![0]}{${fence!.length},}[ \\t]*$`);
      let end = index + 1;
      while (end < lines.length && !closer.test(lines[end]!)) end += 1;
      const code = lines
        .slice(index + 1, end)
        .map((entry) => stripColumns(entry, cols))
        .join("\n");
      const language = info!.trim().split(/\s+/)[0] ?? "";
      out.push(hold(codeMacro(code, language)));
      inParagraph = false;
      index = end;
      continue;
    }

    const listOpen = cols < base + 4 ? LIST_ITEM_OPEN.exec(line) : null;
    if (listOpen !== null) {
      const afterMarker = cols + listOpen[2]!.length;
      const afterSep =
        listOpen[3] === "" ? afterMarker + 1 : columnWidthAfter(afterMarker, listOpen[3]!);
      const contentIndent = afterSep - afterMarker >= 5 ? afterMarker + 1 : afterSep;
      listStack.push(contentIndent);
      inParagraph = line.slice(listOpen[0].length).trim() !== "";
      out.push(line);
      continue;
    }

    const trimmed = stripColumns(line, base);
    inParagraph = !(/^#{1,6}(?:\s|$)/.test(trimmed) || THEMATIC_BREAK.test(trimmed));
    out.push(line);
  }
  return out.join("\n");
}

/** Swaps Markdown links `[label](url)` for held Jira links, counting nested URL parentheses. */
function holdLinks(text: string, hold: (text: string) => string): string {
  let out = "";
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf("[", at);
    if (open === -1) return out + text.slice(at);
    const close = text.indexOf("]", open + 1);
    if (close === -1 || text[close + 1] !== "(") {
      out += text.slice(at, open + 1);
      at = open + 1;
      continue;
    }
    const label = text.slice(open + 1, close);
    if (label.length === 0 || label.includes("\n") || label.includes("[")) {
      out += text.slice(at, open + 1);
      at = open + 1;
      continue;
    }
    let cursor = close + 2;
    let depth = 0;
    let end = -1;
    let url = "";
    while (cursor < text.length) {
      const ch = text[cursor]!;
      if (/\s/.test(ch)) break;
      if (ch === "\\" && cursor + 1 < text.length) {
        const next = text[cursor + 1]!;
        if (next === "(" || next === ")" || next === "\\") {
          url += next;
          cursor += 2;
          continue;
        }
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        if (depth === 0) {
          end = cursor;
          break;
        }
        depth -= 1;
      }
      url += ch;
      cursor += 1;
    }
    if (end <= close + 2) {
      out += text.slice(at, open + 1);
      at = open + 1;
      continue;
    }
    out += text.slice(at, open);
    out += hold(`[${inlineMarkdownToWiki(label)}|${url}]`);
    at = end + 1;
  }
  return out;
}

/** Bold becomes a private marker first, so the single stars left are the italics. */
function inlineMarkdownToWiki(text: string): string {
  return text
    .replace(/\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g, "\u0001_$1_\u0001")
    .replace(
      /\*\*(?=\S)(.+?)(?<=\S)\*\*|(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/g,
      (_, star, underscore) => `\u0001${star ?? underscore}\u0001`,
    )
    .replace(ITALIC_MD, "$1_$2_")
    .replaceAll("\u0001", "*");
}
