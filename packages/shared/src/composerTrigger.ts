import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts";
import type { Link, Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

export type ComposerTriggerKind = "path" | "pull-request" | "slash-command" | "skill";
export type ComposerSlashCommand = "model" | "plan" | "default";

export interface ComposerTrigger {
  kind: ComposerTriggerKind;
  query: string;
  rangeStart: number;
  rangeEnd: number;
}

function composerFileLinkBasename(path: string): string {
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
}

// Emphasis markers too: `__init__.py` would otherwise render as bold "init.py",
// which no longer matches the path, so the label shows beside the chip.
function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/[\\[\]*_]/g, "\\$&");
}

function encodeMarkdownLinkDestination(path: string): string {
  return encodeURI(path)
    .replaceAll("(", "%28")
    .replaceAll(")", "%29")
    .replaceAll("#", "%23")
    .replaceAll("?", "%3F")
    .replaceAll("\\", "%5C");
}

export function serializeComposerFileLink(path: string): string {
  const label = escapeMarkdownLinkLabel(composerFileLinkBasename(path));
  return `[${label}](${encodeMarkdownLinkDestination(path)})`;
}

const PLUGIN_MENTION_PATTERN = /\[@((?:\\[\\[\]*_]|[^\r\n\\\]])+)\]\(plugin:\/\/([^\s)]+)\)/gu;

export function serializeComposerPluginMention(plugin: {
  readonly id: string;
  readonly displayName: string;
}): string {
  const label = escapeMarkdownLinkLabel(plugin.displayName.replace(/[\r\n]+/g, " "));
  return "[@" + label + "](plugin://" + encodeMarkdownLinkDestination(plugin.id) + ")";
}

export function* matchComposerPluginMentions(text: string) {
  for (const match of text.matchAll(PLUGIN_MENTION_PATTERN)) {
    const [, label, encodedId] = match;
    if (!label || !encodedId) continue;
    let id: string;
    try {
      id = decodeURIComponent(encodedId);
    } catch {
      continue;
    }
    if (!id.trim() || /[\r\n]/.test(id)) continue;
    yield {
      id,
      name: label.replace(/\\([\\[\]*_])/g, "$1"),
      start: match.index,
      end: match.index + match[0].length,
      source: match[0],
    };
  }
}

const DELEGATED_SKILL_MENTION_PATTERN =
  /^\[@((?:\\[\\[\]*_]|[^\r\n\\\]])+)\]\(t3skill:\/\/([^/\s)]+)\/([a-zA-Z0-9][a-zA-Z0-9:_-]*)\)$/u;
const delegatedSkillMarkdown = unified().use(remarkParse).freeze();

function* delegatedSkillLinks(node: Nodes): Iterable<Link> {
  if (node.type === "link" && node.url.startsWith("t3skill://")) yield node;
  if ("children" in node) {
    for (const child of node.children) yield* delegatedSkillLinks(child);
  }
}

export function serializeComposerDelegatedSkillMention(input: {
  readonly instanceId: string;
  readonly name: string;
  readonly displayName: string;
}): string {
  const label = escapeMarkdownLinkLabel(input.displayName.replace(/[\r\n]+/g, " "));
  return `[@${label}](t3skill://${encodeMarkdownLinkDestination(input.instanceId)}/${input.name})`;
}

export function* matchComposerDelegatedSkillMentions(text: string) {
  if (!text.includes("(t3skill://")) return;
  for (const link of delegatedSkillLinks(delegatedSkillMarkdown.parse(text))) {
    const start = link.position?.start.offset;
    const end = link.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const source = text.slice(start, end);
    const match = DELEGATED_SKILL_MENTION_PATTERN.exec(source);
    if (match === null) continue;
    const [, label, encodedInstanceId, name] = match;
    if (!label || !encodedInstanceId || !name) continue;
    let instanceId: string;
    try {
      instanceId = decodeURIComponent(encodedInstanceId);
    } catch {
      continue;
    }
    if (!instanceId.trim() || /[\r\n]/.test(instanceId)) continue;
    yield {
      instanceId,
      name,
      label: label.replace(/\\([\\[\]*_])/g, "$1"),
      start,
      end,
      source,
    };
  }
}

export function selectedSkillMentions(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "text" | "createdBy" | "creationSource" | "context" | "scheduledTaskId" | "senderThreadId"
  >,
) {
  if (
    message.createdBy !== "user" ||
    (message.creationSource !== "web" && message.creationSource !== "mobile") ||
    message.context?.guest !== undefined ||
    message.scheduledTaskId !== undefined ||
    message.senderThreadId !== undefined
  )
    return [];
  return Array.from(matchComposerDelegatedSkillMentions(message.text));
}

function clampCursor(text: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return text.length;
  return Math.max(0, Math.min(text.length, Math.floor(cursor)));
}

function isWhitespace(char: string): boolean {
  return char === " " || char === "\n" || char === "\t" || char === "\r";
}

/** A second slash or backslash makes the whole word a path, even when the caret precedes it. */
export function isPathWord(
  text: string,
  wordStart: number,
  cursor: number,
  isWhitespaceChar: (char: string) => boolean,
): boolean {
  let wordEnd = cursor;
  while (wordEnd < text.length && !isWhitespaceChar(text[wordEnd] ?? "")) {
    wordEnd += 1;
  }
  return /[/\\]/.test(text.slice(wordStart + 1, wordEnd));
}

/**
 * `$5`, `€9.99` and `$10k` are money, not skills. Matches the amounts the inline skill
 * token regexes already refuse to render as skills, plus the punctuation prose puts after
 * one (`$10k.`, `($5)`).
 */
export function isCurrencyAmountQuery(query: string): boolean {
  return /^\.?[0-9][0-9,._]*(?:[kKmMbBtT]|[eE][0-9]+)?[.,;:!?)]*$/.test(query);
}

export function detectComposerPullRequestTrigger(token: string, cursor: number) {
  if (/^[@\p{Sc}]/u.test(token)) return null;
  const match = /(?:^|\p{Ps})#([\p{L}\p{N}][\p{L}\p{N}_-]*)?$/u.exec(token);
  if (!match) return null;
  const query = match[1] ?? "";
  return {
    kind: "pull-request" as const,
    query,
    rangeStart: cursor - query.length - 1,
    rangeEnd: cursor,
  };
}

export function detectComposerTrigger(
  text: string,
  cursorInput: number,
  isWhitespaceChar?: (char: string) => boolean,
): ComposerTrigger | null {
  const cursor = clampCursor(text, cursorInput);
  const wsCheck = isWhitespaceChar ?? isWhitespace;
  let tokenIdx = cursor - 1;
  while (tokenIdx >= 0 && !wsCheck(text[tokenIdx] ?? "")) {
    tokenIdx -= 1;
  }
  const tokenStart = tokenIdx + 1;

  const token = text.slice(tokenStart, cursor);
  if (token.startsWith("/")) {
    if (isPathWord(text, tokenStart, cursor, wsCheck)) return null;
    return {
      kind: "slash-command",
      query: token.slice(1),
      rangeStart: tokenStart,
      rangeEnd: cursor,
    };
  }
  const pullRequestTrigger = detectComposerPullRequestTrigger(token, cursor);
  if (pullRequestTrigger) return pullRequestTrigger;
  const skillPrefix = /^\p{Sc}/u.exec(token);
  if (skillPrefix) {
    if (isCurrencyAmountQuery(token.slice(skillPrefix[0].length))) return null;
    return {
      kind: "skill",
      query: token.slice(skillPrefix[0].length),
      rangeStart: tokenStart,
      rangeEnd: cursor,
    };
  }
  if (!token.startsWith("@")) {
    return null;
  }

  return {
    kind: "path",
    query: token.slice(1),
    rangeStart: tokenStart,
    rangeEnd: cursor,
  };
}

export function replaceTextRange(
  text: string,
  rangeStart: number,
  rangeEnd: number,
  replacement: string,
): { text: string; cursor: number } {
  const safeStart = Math.max(0, Math.min(text.length, rangeStart));
  const safeEnd = Math.max(safeStart, Math.min(text.length, rangeEnd));
  const nextText = `${text.slice(0, safeStart)}${replacement}${text.slice(safeEnd)}`;
  return { text: nextText, cursor: safeStart + replacement.length };
}

/** A message that only invokes a slash command, such as `/context all`, not a path like `/src/a.ts`. */
export function isSlashCommand(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
}): boolean {
  return message.attachments.length === 0 && /^\/[\w:-]+(?:\s|$)/u.test(message.text.trim());
}

/** `/clear` as the whole message arms a fresh session instead of sending. */
export function isClearComposerCommand(text: string): boolean {
  return /^\/clear\s*$/i.test(text.trim());
}

/** `/side [prompt]`, or its alias `/btw [prompt]`, as the whole message. */
export function parseSideChatCommand(text: string): { prompt: string } | null {
  const match = /^\/(?:side|btw)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return match ? { prompt: match[1]?.trim() ?? "" } : null;
}
