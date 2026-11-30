export type SlackMrkdwnNode =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "link"; readonly url: string; readonly label: string }
  | { readonly type: "code"; readonly text: string }
  | { readonly type: "pre"; readonly text: string }
  | { readonly type: "bold" | "italic" | "strike"; readonly children: SlackMrkdwnNode[] }
  | { readonly type: "break" };

const EMPHASIS = { "*": "bold", _: "italic", "~": "strike" } as const;
type EmphasisMarker = keyof typeof EMPHASIS;
const LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const WORD_CHARACTER = /[\p{L}\p{N}]/u;
const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">" };

function decodeEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt);/g, (entity) => ENTITIES[entity]!);
}

export function safeLinkUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    return LINK_PROTOCOLS.has(url.protocol) ? raw : null;
  } catch {
    return null;
  }
}

export type SlackMentionNames = ReadonlyMap<string, string>;

function controlSequence(
  body: string,
  mentionNames: SlackMentionNames | undefined,
): SlackMrkdwnNode {
  const bar = body.indexOf("|");
  const target = bar === -1 ? body : body.slice(0, bar);
  const label = bar === -1 ? "" : decodeEntities(body.slice(bar + 1));
  if (target.startsWith("@")) {
    const id = target.slice(1);
    return { type: "text", text: `@${label || mentionNames?.get(id) || id}` };
  }
  if (target.startsWith("#")) return { type: "text", text: `#${label || target.slice(1)}` };
  if (target.startsWith("!")) {
    return { type: "text", text: label || `@${target.slice(1).split("^")[0]}` };
  }
  const url = decodeEntities(target);
  const safe = safeLinkUrl(url);
  return safe === null
    ? { type: "text", text: label || url }
    : { type: "link", url: safe, label: label || safe };
}

const isWordCharacter = (character: string | undefined) =>
  character !== undefined && WORD_CHARACTER.test(character);
const isSpace = (character: string | undefined) => character === undefined || /\s/.test(character);

function canOpen(text: string, index: number): boolean {
  return !isWordCharacter(text[index - 1]) && !isSpace(text[index + 1]);
}

function canClose(text: string, index: number): boolean {
  return !isSpace(text[index - 1]) && !isWordCharacter(text[index + 1]);
}

/** Index just past an inline code span or control sequence starting at `index`, if one does. */
function atomicSpanEnd(text: string, index: number): number | null {
  const character = text[index];
  if (character !== "`" && character !== "<") return null;
  const close = text.indexOf(character === "`" ? "`" : ">", index + 1);
  if (close === -1) return null;
  const body = text.slice(index + 1, close);
  if (body.length === 0 || body.includes("\n") || (character === "<" && body.includes("<"))) {
    return null;
  }
  return close + 1;
}

/**
 * `unclosed` holds the indexes a failed scan for this marker walked. Scans that reach one of them
 * follow the same path to the same end, so they fail without rescanning the line.
 */
function findEmphasisClose(
  text: string,
  open: number,
  marker: EmphasisMarker,
  unclosed: Set<number>,
): number | null {
  const walked: number[] = [];
  let index = open + 1;
  while (index < text.length && !unclosed.has(index)) {
    walked.push(index);
    const character = text[index];
    if (character === "\n") break;
    const spanEnd = atomicSpanEnd(text, index);
    if (spanEnd !== null) {
      index = spanEnd;
      continue;
    }
    if (character === marker && index > open + 1 && canClose(text, index)) return index;
    index++;
  }
  for (const walkedIndex of walked) unclosed.add(walkedIndex);
  return null;
}

function parseInline(
  text: string,
  allowBlocks: boolean,
  mentionNames: SlackMentionNames | undefined,
): SlackMrkdwnNode[] {
  const nodes: SlackMrkdwnNode[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer.length > 0) nodes.push({ type: "text", text: decodeEntities(buffer) });
    buffer = "";
  };

  const unclosed = { "*": new Set<number>(), _: new Set<number>(), "~": new Set<number>() };
  let index = 0;
  while (index < text.length) {
    const character = text[index]!;

    if (allowBlocks && text.startsWith("```", index)) {
      const close = text.indexOf("```", index + 3);
      if (close !== -1) {
        flush();
        const body = text
          .slice(index + 3, close)
          .replace(/^\n/, "")
          .replace(/\n$/, "");
        nodes.push({ type: "pre", text: decodeEntities(body) });
        index = close + 3;
        continue;
      }
    }

    const spanEnd = atomicSpanEnd(text, index);
    if (spanEnd !== null) {
      flush();
      const body = text.slice(index + 1, spanEnd - 1);
      nodes.push(
        character === "`"
          ? { type: "code", text: decodeEntities(body) }
          : controlSequence(body, mentionNames),
      );
      index = spanEnd;
      continue;
    }

    if (character === "\n") {
      flush();
      nodes.push({ type: "break" });
      index++;
      continue;
    }

    if (character in EMPHASIS && canOpen(text, index)) {
      const marker = character as EmphasisMarker;
      const close = findEmphasisClose(text, index, marker, unclosed[marker]);
      if (close !== null) {
        flush();
        nodes.push({
          type: EMPHASIS[marker],
          children: parseInline(text.slice(index + 1, close), false, mentionNames),
        });
        index = close + 1;
        continue;
      }
    }

    buffer += character;
    index++;
  }
  flush();
  return nodes;
}

/**
 * Slack mrkdwn is not Markdown: `*x*` is bold, `<url|label>` is a link, and `&`, `<`, `>` arrive
 * as entities. Markers that never close stay literal text, and only http, https and mailto
 * URLs become links. A user mention without a label takes its name from `mentionNames`, else
 * shows its id.
 */
export function parseSlackMrkdwn(
  text: string,
  mentionNames?: SlackMentionNames,
): SlackMrkdwnNode[] {
  return parseInline(text, true, mentionNames);
}
