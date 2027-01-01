import { isClosingFence, parseOpeningFence } from "@t3tools/shared/composerCodeFence";
import { splitPromptIntoComposerSegments } from "./mentions.ts";
import {
  inlineMarkdownUnitMarks,
  parseInlineMarkdown,
  RULE_LINE,
  type RichTextMark,
} from "./richText.ts";
import { composerMathRanges } from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "./markdownMath.ts";

export type SkillMeta = { label: string; description: string | null };

export type IsKnownModel = (instanceId: string, model: string) => boolean;

export interface ChipResolver {
  skill: (name: string) => SkillMeta | null;
  model: IsKnownModel;
}

export const NO_MODELS: IsKnownModel = () => false;

export const MARK_NESTING_ORDER: RichTextMark[] = ["strike", "bold", "italic", "code"];

export const MARK_TO_TIPTAP: Record<RichTextMark, string> = {
  bold: "bold",
  italic: "italic",
  strike: "strike",
  code: "code",
};

export function randomNodeKey(): string {
  // oxlint-disable-next-line effecttsgo/global-random -- ProseMirror node keys are built outside Effect.
  return `tiptap-${Math.random().toString(36).slice(2)}`;
}

export interface TaskLinePrefix {
  indent: string;
  checked: boolean;
  markerSpace: string;
  contentSpace: string;
}

export function parseTaskPrefix(
  head: string,
): { prefix: TaskLinePrefix; markerLength: number } | null {
  const match = head.match(/^([ \t]*)-([ \t]+)\[([ xX])\]([ \t]*)/);
  if (!match) return null;
  const after = head.slice(match[0].length);
  if (after.length > 0 && !match[4]) return null;
  return {
    prefix: {
      indent: match[1] ?? "",
      checked: (match[3] ?? " ").toLowerCase() === "x",
      markerSpace: match[2]!,
      contentSpace: match[4]!,
    },
    markerLength: match[0].length,
  };
}

// The owner may be offscreen or edited since recording started. Use the Markdown that will be rebuilt.
export function richTextAppendBoundary(
  text: string,
  transcript: string,
): "line" | "mark" | "space" | undefined {
  const start = text.lastIndexOf("\n") + 1;
  const line = text.slice(start);
  const block = parseOpeningFence(line) || RULE_LINE.test(line);
  const bareMarker = parseListPrefix(line)?.markerLength === line.length && !/[ \t]$/.test(line);
  if (!block && !bareMarker && !/[*_~`]$/.test(line)) return;

  // Match the editor's column-zero fences. Markdown also accepts indented openers.
  let fence: string | undefined;
  for (const previous of text.slice(0, start).split("\n")) {
    if (!fence) fence = parseOpeningFence(previous)?.fence;
    else if (isClosingFence(previous, fence)) fence = undefined;
  }
  if (fence) return isClosingFence(line, fence) ? "line" : undefined;
  if (block) return "line";
  if (bareMarker) return "space";

  // The sent message also recognizes underscore emphasis. Only force a space if the mark would break.
  const underscores = line.endsWith("_");
  if (inlineMarkdownUnitMarks(line, underscores).at(-1) !== null) return;
  const joined = inlineMarkdownUnitMarks(line + transcript.slice(0, 2), underscores);
  return joined[line.length - 1] === null ? "mark" : "space";
}

export type ListLinePrefix =
  | ({ kind: "task" } & TaskLinePrefix)
  | { kind: "bullet" | "ordered"; indent: string; marker: string; space: string };

export function trackDiffHunk(lineAt: (index: number) => string | undefined) {
  // Context consumes a line from both ranges. Additions and deletions consume one.
  let oldLeft = 0;
  let newLeft = 0;
  let blankIsContext = false;
  const take = (line: string) => {
    if (line === "" || line.startsWith(" ")) {
      oldLeft -= 1;
      newLeft -= 1;
    } else if (line.startsWith("-")) oldLeft -= 1;
    else if (line.startsWith("+")) newLeft -= 1;
    else return line.startsWith("\\ ");
    return true;
  };
  // Git reads an empty line as context, because copying often drops its only space. One also
  // follows a cut-off hunk, so it is context only when the lines from it use up both ranges exactly.
  const completesFrom = (start: number) => {
    const left = [oldLeft, newLeft] as const;
    let fits = true;
    for (let index = start; fits && (oldLeft > 0 || newLeft > 0); index += 1) {
      const source = lineAt(index);
      fits =
        source !== undefined &&
        (source.includes("\n") ? source.split("\n").every(take) : take(source)) &&
        oldLeft >= 0 &&
        newLeft >= 0;
    }
    [oldLeft, newLeft] = left;
    return fits;
  };
  const consume = (line: string, index: number, alone: boolean) => {
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: |$)/.exec(line);
    if (header) {
      oldLeft = Number(header[1] ?? 1);
      newLeft = Number(header[2] ?? 1);
      blankIsContext = false;
      return true;
    }
    if (oldLeft + newLeft <= 0) return false;
    if (line === "" && !blankIsContext) blankIsContext = alone && completesFrom(index);
    if ((line === "" && !blankIsContext) || !take(line)) oldLeft = newLeft = 0;
    else if (oldLeft + newLeft >= 0) return true;
    return false;
  };
  return (index: number) => {
    const source = lineAt(index);
    if (source === undefined) return false;
    if (!source.includes("\n")) return consume(source, index, true);
    // Editable math can hold several patch lines in a single paragraph.
    return source.split("\n").every((line) => consume(line, index, false));
  };
}

export function parseListPrefix(
  line: string,
): { prefix: ListLinePrefix; markerLength: number } | null {
  const task = parseTaskPrefix(line);
  if (task) return { prefix: { kind: "task", ...task.prefix }, markerLength: task.markerLength };
  const ordered = /^([ \t]*)(\d{1,9}[.)])((?:[ \t]+)|$)/.exec(line);
  if (ordered) {
    return {
      prefix: { kind: "ordered", indent: ordered[1]!, marker: ordered[2]!, space: ordered[3]! },
      markerLength: ordered[0].length,
    };
  }
  const bullet = /^([ \t]*)([-*+])((?:[ \t]+)|$)/.exec(line);
  if (bullet) {
    return {
      prefix: { kind: "bullet", indent: bullet[1]!, marker: bullet[2]!, space: bullet[3]! },
      markerLength: bullet[0].length,
    };
  }
  return null;
}

function listKey(prefix: ListLinePrefix): string {
  if (prefix.kind === "task") return "task";
  if (prefix.kind === "ordered") return `ordered:${prefix.marker.slice(-1)}`;
  return `bullet:${prefix.marker}`;
}

type InlineJson = Record<string, unknown>;
type AtomJson = { type: string; attrs: Record<string, unknown> };

interface DocLine {
  list: ListLinePrefix | null;
  inline: InlineJson[];
}

/** Null for a `$name` or `model:` reference the resolver does not know: it stays editable text. */
export function atomJsonForSegment(
  segment: Exclude<ReturnType<typeof splitPromptIntoComposerSegments>[number], { type: "text" }>,
  chips: ChipResolver,
): AtomJson | null {
  if (segment.type === "mention") {
    return {
      type: "composer-mention",
      attrs: { path: segment.path, source: segment.source },
    };
  }
  if (segment.type === "secret") {
    return { type: "composer-secret", attrs: { name: segment.name, source: segment.source } };
  }
  if (segment.type === "skill") {
    const meta = chips.skill(segment.name);
    if (!meta) return null;
    return {
      type: "composer-skill",
      attrs: {
        skillName: segment.name,
        skillLabel: meta.label,
        skillDescription: meta.description,
      },
    };
  }
  if (segment.type === "model") {
    if (!chips.model(segment.instanceId, segment.model)) return null;
    return {
      type: "composer-model",
      attrs: { instanceId: segment.instanceId, model: segment.model, source: segment.source },
    };
  }
  if (segment.type === "citation") {
    return {
      type: "composer-citation",
      attrs: { citation: segment.citation, source: segment.source, citeKey: randomNodeKey() },
    };
  }
  return {
    type: "composer-context-reference",
    attrs: {
      kind: segment.kind,
      contextId: segment.contextId,
      label: segment.label,
      source: segment.source,
    },
  };
}

interface PendingItem {
  prefix: ListLinePrefix;
  content: InlineJson[];
  children: PendingList[];
}

interface PendingList {
  key: string;
  items: PendingItem[];
}

function listJson(list: PendingList): InlineJson {
  const first = list.items[0]!.prefix;
  const items = list.items.map((item) => {
    const content = [
      { type: "paragraph", content: item.content },
      ...item.children.map((child) => listJson(child)),
    ];
    if (item.prefix.kind === "task") {
      return {
        type: "taskItem",
        attrs: {
          checked: item.prefix.checked,
          indent: item.prefix.indent,
          markerSpace: item.prefix.markerSpace,
          contentSpace: item.prefix.contentSpace,
        },
        content,
      };
    }
    return {
      type: "listItem",
      attrs: { indent: item.prefix.indent, marker: item.prefix.marker, space: item.prefix.space },
      content,
    };
  });
  if (first.kind === "task") return { type: "taskList", content: items };
  if (first.kind === "ordered") {
    return {
      type: "orderedList",
      attrs: { start: Number.parseInt(first.marker, 10) || 1 },
      content: items,
    };
  }
  return { type: "bulletList", content: items };
}

function textJsonForSpan(text: string, marks: RichTextMark[]): Record<string, unknown> {
  const json: Record<string, unknown> = { type: "text", text };
  if (marks.length > 0) {
    json.marks = [...marks]
      .sort((a, b) => MARK_NESTING_ORDER.indexOf(a) - MARK_NESTING_ORDER.indexOf(b))
      .map((mark) => ({ type: MARK_TO_TIPTAP[mark] }));
  }
  return json;
}

/** Keeps literalLength leading characters unstyled so path queries reach file search unchanged. */
export function buildTiptapContent(
  value: string,
  skillLabelFor: (name: string) => SkillMeta | null,
  options?: {
    styling?: boolean;
    blocks?: boolean;
    literalText?: boolean;
    literalLength?: number;
    isKnownModel?: IsKnownModel;
  },
): Record<string, unknown>[] {
  const chips = { skill: skillLabelFor, model: options?.isKnownModel ?? NO_MODELS };
  if (options?.literalText) {
    return value.split("\n").map((line) => ({
      type: "paragraph",
      ...(line ? { content: [{ type: "text", text: line }] } : {}),
    }));
  }
  const styling = options?.styling ?? true;
  const blockSyntax = styling && (options?.blocks ?? true);
  let sentinel = "\uFFFC";
  for (let codePoint = 0xe000; value.includes(sentinel); codePoint += 1) {
    sentinel = String.fromCodePoint(codePoint);
  }
  const atoms: InlineJson[] = [];
  const atomSources: string[] = [];
  const literal = value.slice(0, options?.literalLength ?? 0);
  const remainder = value.slice(literal.length);
  // A ```math fence is a code block when block syntax is on; leave it to the fence loop.
  const formulas = composerMathRanges(remainder, markdownMathRanges).filter((formula) => {
    const start = literal.length + formula.start;
    if (!blockSyntax || (start > 0 && value[start - 1] !== "\n")) return true;
    const lineEnd = remainder.indexOf("\n", formula.start);
    return !parseOpeningFence(remainder.slice(formula.start, lineEnd < 0 ? undefined : lineEnd));
  });
  let offset = 0;
  const chunks: Array<{ text: string } | { source: string }> = [];
  for (const formula of formulas) {
    chunks.push({ text: remainder.slice(offset, formula.start) }, { source: formula.source });
    offset = formula.end;
  }
  chunks.push({ text: remainder.slice(offset) });
  // Math stays editable source. Shield its commands and Markdown-like markers
  // from styling and context-chip parsing, then restore ordinary text nodes.
  const text = chunks
    .map((chunk) => {
      if ("source" in chunk) {
        atoms.push(textJsonForSpan(chunk.source, []));
        atomSources.push(chunk.source);
        return sentinel;
      }
      return splitPromptIntoComposerSegments(chunk.text)
        .map((segment) => {
          if (segment.type === "text") return segment.text;
          const atom = atomJsonForSegment(segment, chips);
          if (!atom) return segment.source;
          atoms.push(atom);
          atomSources.push(segment.source);
          return sentinel;
        })
        .join("");
    })
    .join("");
  let atomIndex = 0;
  const buildInline = (content: string): InlineJson[] => {
    // The composer writes emphasis with `*`, so `_` stays text: pasted `__init__` must not become `**init**`.
    const spans = styling ? parseInlineMarkdown(content, false) : [{ text: content, marks: [] }];
    const inline: InlineJson[] = [];
    for (const span of spans) {
      span.text.split(sentinel).forEach((piece, index) => {
        if (index > 0) {
          const atom = atoms[atomIndex++]!;
          inline.push({ ...atom, marks: textJsonForSpan("", span.marks).marks });
        }
        if (piece) inline.push(textJsonForSpan(piece, span.marks));
      });
    }
    return inline;
  };
  const buildDocLine = (line: string): DocLine => {
    const parsed = blockSyntax ? parseListPrefix(line) : null;
    const content = parsed ? line.slice(parsed.markerLength) : line;
    return { list: parsed?.prefix ?? null, inline: buildInline(content) };
  };

  const sourceLines = text.split("\n");
  const entries: (
    | { code: Record<string, unknown> }
    | { rule: string }
    | { heading: { level: number; space: string; inline: InlineJson[] } }
    | { quote: { prefix: string; inline: InlineJson[] } }
    | { line: DocLine }
  )[] = [];
  const restoreSources = (line: string) =>
    line.includes(sentinel) ? line.replaceAll(sentinel, () => atomSources[atomIndex++]!) : line;

  // A hunk looks ahead of the line being built, so its lines get their atom sources up front.
  let sourceIndex = 0;
  const lineSources = blockSyntax
    ? sourceLines.map((line) =>
        line.includes(sentinel)
          ? line.replaceAll(sentinel, () => atomSources[sourceIndex++]!)
          : line,
      )
    : sourceLines;
  const inHunk = trackDiffHunk((index) => lineSources[index]);
  for (let index = 0; index < sourceLines.length; index += 1) {
    const line = sourceLines[index]!;
    if (index === 0 && literal) {
      entries.push({
        line: { list: null, inline: [textJsonForSpan(literal, []), ...buildInline(line)] },
      });
      continue;
    }
    if (blockSyntax && inHunk(index)) {
      entries.push({ line: { list: null, inline: buildInline(line) } });
      continue;
    }
    const opening = blockSyntax ? parseOpeningFence(line) : null;
    if (!opening) {
      if (blockSyntax && RULE_LINE.test(line)) {
        entries.push({ rule: line });
        continue;
      }
      const heading = blockSyntax ? /^(#{1,6})([ \t]+)([^\n]*)$/.exec(line) : null;
      if (heading) {
        entries.push({
          heading: {
            level: heading[1]!.length,
            space: heading[2]!,
            inline: buildInline(heading[3]!),
          },
        });
        continue;
      }
      const quote = blockSyntax ? /^(>[ \t]*)([^\n]*)$/.exec(line) : null;
      if (quote) entries.push({ quote: { prefix: quote[1]!, inline: buildInline(quote[2]!) } });
      else entries.push({ line: buildDocLine(line) });
      continue;
    }
    const language = restoreSources(opening.language);
    const body: string[] = [];
    let cursor = index + 1;
    let close = "";
    while (cursor < sourceLines.length) {
      const candidate = sourceLines[cursor]!;
      if (isClosingFence(candidate, opening.fence)) {
        close = `\n${candidate}`;
        break;
      }
      body.push(restoreSources(candidate));
      cursor += 1;
    }
    const closed = cursor < sourceLines.length;
    const content = body.join("\n");
    entries.push({
      code: {
        type: "codeBlock",
        attrs: { language, fence: opening.fence, close, hasBodyLine: body.length > 0 },
        ...(content ? { content: [{ type: "text", text: content }] } : {}),
      },
    });
    index = closed ? cursor : sourceLines.length;
  }

  const blocks: Record<string, unknown>[] = [];
  let rootLists: PendingList[] = [];
  let stack: { indent: string; list: PendingList; container: PendingList[] }[] = [];
  const flushLists = () => {
    for (const list of rootLists) blocks.push(listJson(list));
    rootLists = [];
    stack = [];
  };
  const openList = (container: PendingList[], key: string): PendingList => {
    const list = { key, items: [] };
    container.push(list);
    return list;
  };
  let openQuote: { prefix: string; content: InlineJson[][] } | null = null;
  const flushQuote = () => {
    if (!openQuote) return;
    blocks.push({
      type: "blockquote",
      attrs: { prefix: openQuote.prefix },
      content: openQuote.content.map((inline) => ({ type: "paragraph", content: inline })),
    });
    openQuote = null;
  };
  const isProseLine = (entry: (typeof entries)[number] | undefined, empty: boolean) =>
    entry !== undefined &&
    "line" in entry &&
    !entry.line.list &&
    (entry.line.inline.length === 0) === empty;
  for (const [entryIndex, entry] of entries.entries()) {
    if ("quote" in entry) {
      flushLists();
      if (openQuote && openQuote.prefix !== entry.quote.prefix) flushQuote();
      openQuote ??= { prefix: entry.quote.prefix, content: [] };
      openQuote.content.push(entry.quote.inline);
      continue;
    }
    // The serializer separates a quote or list from the prose after it with one blank line; it is not an empty paragraph.
    // After a list it precedes any empty paragraphs the user left, so those survive.
    // Markdown reads a numbered item that does not start at 1 straight after a line as more of that line.
    const afterProse = isProseLine(entries[entryIndex - 1], false) && isProseLine(entry, true);
    let proseIndex = entryIndex + 1;
    if (afterProse || (openQuote === null && rootLists.length > 0 && isProseLine(entry, true))) {
      while (isProseLine(entries[proseIndex], true)) proseIndex += 1;
    }
    const blockSeparator =
      (openQuote !== null || rootLists.length > 0) &&
      isProseLine(entry, true) &&
      isProseLine(entries[proseIndex], false);
    const next = entries[proseIndex];
    const laterListSeparator =
      afterProse &&
      next !== undefined &&
      "line" in next &&
      next.line.list?.kind === "ordered" &&
      Number.parseInt(next.line.list.marker, 10) !== 1;
    flushQuote();
    if (blockSeparator || laterListSeparator) {
      flushLists();
      continue;
    }
    if ("code" in entry) {
      flushLists();
      blocks.push(entry.code);
      continue;
    }
    if ("rule" in entry) {
      flushLists();
      blocks.push({ type: "horizontalRule", attrs: { source: entry.rule } });
      continue;
    }
    if ("heading" in entry) {
      flushLists();
      blocks.push({
        type: "heading",
        attrs: { level: entry.heading.level, space: entry.heading.space },
        content: entry.heading.inline,
      });
      continue;
    }
    const line = entry.line;
    if (!line.list) {
      flushLists();
      blocks.push({ type: "paragraph", content: line.inline });
      continue;
    }
    const item: PendingItem = { prefix: line.list, content: line.inline, children: [] };
    const key = listKey(line.list);
    const indent = line.list.indent;
    for (;;) {
      const top = stack[stack.length - 1];
      if (!top) {
        stack.push({ indent, list: openList(rootLists, key), container: rootLists });
        continue;
      }
      if (top.indent === indent) {
        if (top.list.key !== key) top.list = openList(top.container, key);
        top.list.items.push(item);
        break;
      }
      if (top.indent !== "" && !indent.startsWith(top.indent)) {
        if (stack.length > 1) {
          stack.pop();
          continue;
        }
        top.indent = indent;
        if (top.list.key !== key) top.list = openList(top.container, key);
        top.list.items.push(item);
        break;
      }
      const parent = top.list.items[top.list.items.length - 1];
      if (!parent) {
        top.list.items.push(item);
        break;
      }
      const list = openList(parent.children, key);
      stack.push({ indent, list, container: parent.children });
      list.items.push(item);
      break;
    }
  }
  flushQuote();
  flushLists();
  return blocks;
}

/** Text appended to such a value belongs on the next line, or it breaks the divider or reopens the block. */
export function endsWithDividerOrClosedCodeBlock(value: string): boolean {
  const lastLine = value.slice(value.lastIndexOf("\n") + 1);
  if (!RULE_LINE.test(lastLine) && !isClosingFence(lastLine, lastLine.slice(0, 3))) return false;
  // Only the whole document tells them from a deleted `---` in a diff or a line of code.
  const last = buildTiptapContent(value, () => null).at(-1);
  return (
    last?.type === "horizontalRule" ||
    (last?.type === "codeBlock" && (last.attrs as { close: string }).close !== "")
  );
}

export function buildDocJson(
  value: string,
  skillLabelFor: (name: string) => SkillMeta | null,
  options?: { styling?: boolean; literalText?: boolean; isKnownModel?: IsKnownModel },
) {
  const content = buildTiptapContent(value, skillLabelFor, options);
  if (content.at(-1)?.type === "horizontalRule") content.push({ type: "paragraph" });
  return { type: "doc", content };
}
