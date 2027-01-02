import { shouldPreserveAssistantLineBreaks } from "./assistantInsights.ts";
import { THREAD_FIND_BLOCK_TAGS } from "./threadFindBlockTags.ts";
import { withoutAskInstruction } from "./askPrompt.ts";
import {
  matchInlineSkills,
  formatProviderSkillDisplayName,
  type InlineSkill,
} from "./inlineSkills.ts";
import {
  hasCodexDirectiveMarker,
  renderCodexInlineDirectivesAsMarkdown,
} from "./codexMarkdownDirectives.ts";
import { blankCodexQuestionFences } from "./codexQuestionBlocks.ts";
import {
  artifactTemplateFromHastProperties,
  codexArtifactTemplatePresentationLabel,
} from "./codexArtifactTemplates.ts";
import { buildFileLinkParentSuffixByPath, fileLinkLabel } from "./fileLinks.ts";
import {
  classifyMarkdownImageSource,
  isMarkdownFileLinkLabel,
  encodeMarkdownLinkBoundaryWhitespace,
  extractMarkdownLinkHrefs,
  extractInlineCodeSpans,
  inlineCodeFilePathCandidate,
  resolveMarkdownFileLink,
  shouldRenderMarkdownImageAsFileLink,
} from "./markdownLinks.ts";
import { mediaKindFromPath } from "./mediaPreview.ts";
import { fileBasename, isWindowsDrivePath } from "./path.ts";
import { upgradeLegacyContextMessage } from "./composerContextLegacy.ts";
import {
  isAttachmentOnlyBootstrapPrompt,
  parseComposerContextHref,
} from "./composerContextReferences.ts";
import { parseAssistantCitationHref } from "./assistantCitations.ts";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "./proposedPlanText.ts";
import { foldThreadSearchCase } from "./threadSearch.ts";
import type { Nodes } from "mdast";
import { defaultHandlers } from "mdast-util-to-hast";
import { recoveredListItemBlocks } from "./markdownListIndentation.ts";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import {
  remarkAssistantInsights,
  CHAT_MARKDOWN_REHYPE_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
  CHAT_USER_MARKDOWN_REMARK_PLUGINS,
  chatMarkdownImageSource,
  decodeMarkdownLinkEscapes,
  type ChatMarkdownImageProperties,
} from "./markdownPipeline.ts";

// Inline wrappers (including Shiki token spans) must not split a search phrase.

function assistantTextProcessor(lineBreaks = false, renderInsights = false) {
  return unified()
    .use(remarkParse)
    .use(renderInsights ? [remarkAssistantInsights] : [])
    .use(lineBreaks ? CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS : CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
}
// Tight <li> unwraps child paragraphs; over-indented <li> skips breakLines in wordsHast.ts.
const listItemHtml = new WeakSet<object>();
const recoveredListItems = new WeakSet<object>();
const recoveredMdastHtml = new WeakSet<object>();
const recoveredParagraphHtml = new WeakSet<object>();
const markRecoveredHtml = (node: Nodes): void => {
  if (node.type === "html") recoveredMdastHtml.add(node);
  else if ("children" in node) node.children.forEach(markRecoveredHtml);
};
function createUserProcessor() {
  return unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS)
    .use(CHAT_USER_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, {
      allowDangerousHtml: true,
      handlers: {
        listItem(state, node, parent) {
          const blocks = recoveredListItemBlocks.get(node);
          if (blocks) {
            for (const child of node.children)
              if (blocks.has(child) && child.type === "paragraph") markRecoveredHtml(child);
          }
          const out = defaultHandlers.listItem(state, node, parent);
          if (blocks && out) recoveredListItems.add(out);
          return out;
        },
        html(state, node, parent) {
          const out = defaultHandlers.html(state, node);
          if (out && parent?.type === "listItem") listItemHtml.add(out);
          if (out && recoveredMdastHtml.has(node)) recoveredParagraphHtml.add(out);
          return out;
        },
      },
    });
}
let assistantProcessor: ReturnType<typeof assistantTextProcessor> | undefined;
let assistantBreaksProcessor: ReturnType<typeof assistantTextProcessor> | undefined;
let insightProcessor: ReturnType<typeof assistantTextProcessor> | undefined;
let insightBreaksProcessor: ReturnType<typeof assistantTextProcessor> | undefined;
let userProcessor: ReturnType<typeof createUserProcessor> | undefined;

interface TextTree {
  readonly type: string;
  readonly tagName?: string;
  readonly value?: string;
  readonly properties?: ChatMarkdownImageProperties & {
    readonly id?: unknown;
    readonly className?: unknown;
    readonly href?: unknown;
    readonly alt?: unknown;
    readonly dataInlineCode?: unknown;
    readonly dataBareDrivePath?: unknown;
  };
  readonly children?: ReadonlyArray<TextTree>;
}

// Fall back for Markdown, autolinks, skill mentions and trimmed whitespace. Tabs between columns
// are literal. Pipes only need a fallback for possible table delimiters. A delimiter row starts with
// whitespace, a colon, a dash or a pipe followed by optional spaces or tabs and a colon or dash.
// Inline links need `](`.
const PLAIN_TEXT_DISQUALIFIER =
  /[\u0000-\u0008\u000B-\u001F\u007F\uFEFF*~<\\@★\p{Sc}]|&(?:#|[a-z][a-z0-9]*;)|(?:^|\n)(?:[ \t#>=:]|\|[ \t]*[:-]|[+-](?!\d)|\d{1,9}[.)](?:[ \t\n]|$))|[ \t](?=\n|$)|\]\(|\bwww\.|\b(?:mailto|xmpp):/iu;

// A slash after a letter or digit (src/app.ts, 1/5) cannot start a bare absolute path.
const UNSAFE_SLASH = /(?<![a-z0-9])\//i;

// `_` between ASCII letters or digits cannot open or close emphasis, but GFM still autolinks
// `www.` after it. Tested before code spans are unwrapped: "`a`_b" can open emphasis.
const UNSAFE_UNDERSCORE = /(?<![a-z0-9])_|_(?![a-z0-9])|_www\./i;

function plainTextThreadFindSegments(markdown: string, preserveBreaks: boolean): string[] | null {
  // CommonMark treats CRLF as one line ending; a lone CR stays disqualified.
  if (markdown.includes("\r")) markdown = markdown.replace(/\r\n/g, "\n");
  if (markdown.includes("/") && UNSAFE_SLASH.test(markdown)) return null;
  if (PLAIN_TEXT_DISQUALIFIER.test(markdown)) return null;
  // Reference and footnote definitions start a line with `[`. Indentation is excluded above.
  if (markdown.includes("]:") && /^\[/m.test(markdown)) return null;
  if (hasCodexDirectiveMarker(markdown)) return null;
  if (markdown.includes("_") && UNSAFE_UNDERSCORE.test(markdown)) return null;
  if (markdown.includes("`")) {
    // With only single backticks, `word` spans pair left to right and render as the word.
    if (markdown.includes("``")) return null;
    markdown = markdown.replace(/`(\w+)`/g, "$1");
    if (markdown.includes("`")) return null;
  }
  let start = 0;
  let end = markdown.length;
  while (start < end && markdown[start] === "\n") start++;
  while (end > start && markdown[end - 1] === "\n") end--;
  if (start === end) return [];
  const trimmed = markdown.slice(start, end);
  const segments: string[] = [];
  for (const paragraph of trimmed.split(/\n{2,}/)) {
    if (!preserveBreaks) {
      const normalized = paragraph.replace(/\n/g, " ");
      if (normalized.trim()) segments.push(normalized);
      continue;
    }
    const lines = paragraph.split("\n");
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!;
      if (!line.trim()) continue;
      segments.push(index === 0 ? line : ` ${line}`);
    }
  }
  return segments;
}

function markdownThreadFindText(
  markdown: string,
  {
    userMessage = false,
    cwd,
    skills = [],
    lineBreaks = false,
    renderInsights = false,
    theme,
    windowsDrivePaths,
    homeDirectory,
  }: {
    userMessage?: boolean;
    cwd: string | undefined;
    skills?: readonly InlineSkill[];
    lineBreaks?: boolean;
    renderInsights?: boolean;
    theme: "dark" | "light" | undefined;
    windowsDrivePaths: boolean | undefined;
    homeDirectory: string | undefined;
  },
): string[] {
  const fast = plainTextThreadFindSegments(markdown, userMessage || lineBreaks);
  if (fast !== null) return fast;
  const renderer = renderInsights
    ? lineBreaks
      ? (insightBreaksProcessor ??= assistantTextProcessor(true, true))
      : (insightProcessor ??= assistantTextProcessor(false, true))
    : userMessage
      ? (userProcessor ??= createUserProcessor())
      : lineBreaks
        ? (assistantBreaksProcessor ??= assistantTextProcessor(true))
        : (assistantProcessor ??= assistantTextProcessor());
  const tree = renderer.runSync(renderer.parse(markdown), markdown);
  const resolvedPaths = (hrefs: string[]) =>
    hrefs.flatMap((href) => {
      const resolved = resolveMarkdownFileLink(href, cwd, cwd, homeDirectory);
      return resolved ? [resolved.position.path] : [];
    });
  const paths = [
    ...resolvedPaths(
      extractMarkdownLinkHrefs(renderCodexInlineDirectivesAsMarkdown(markdown, { gfm: true })).map(
        (href) => encodeMarkdownLinkBoundaryWhitespace(decodeMarkdownLinkEscapes(href), true),
      ),
    ),
    // Inline `C:\x` that chat keeps as code is not a chip, so it takes no part in naming.
    ...resolvedPaths(
      extractInlineCodeSpans(markdown).flatMap((span) => inlineCodeFilePathCandidate(span) ?? []),
    ).filter((path) => windowsDrivePaths !== false || !isWindowsDrivePath(path)),
  ];
  const parentSuffixes = buildFileLinkParentSuffixByPath(paths);
  const segments: string[] = [];
  let text = "";
  let trimFloor = 0;
  const flush = () => {
    if (text.trim()) segments.push(text);
    text = "";
    trimFloor = 0;
  };
  const breakLine = (next = "") => {
    let end = text.length;
    while (end > trimFloor && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
    text = text.slice(0, end);
    flush();
    text = ` ${next}`;
  };
  const isInline = (n?: TextTree): n is TextTree =>
    Boolean(n && !THREAD_FIND_BLOCK_TAGS.has(n.tagName ?? ""));
  const labelText = (node: TextTree): string =>
    node.value ?? (node.children ?? []).map(labelText).join("");
  const visit = (
    node: TextTree,
    inPre = false,
    inlineSkills = false,
    inAnchor = false,
    rawBreak: "p" | "li" | false = false,
  ) => {
    const href = node.properties?.href ?? node.properties?.src;
    if (userMessage && typeof href === "string" && parseComposerContextHref(href)) {
      flush();
      return;
    }
    const citation =
      node.tagName === "a" && typeof href === "string" ? parseAssistantCitationHref(href) : null;
    if (citation) {
      // The quote card is not searched, and it splits the text before it from its comment.
      flush();
      text += (citation.comment ?? "").replace(/\r?\n/g, " ");
      return;
    }
    {
      let candidate: string | null = null;
      if (node.tagName === "a" && typeof href === "string") {
        candidate = href;
      } else if (node.tagName === "img") {
        const source = chatMarkdownImageSource(node.properties, theme);
        if (source) {
          const { authoredSrc, classifiedSrc } = source;
          if (
            shouldRenderMarkdownImageAsFileLink(
              classifyMarkdownImageSource(classifiedSrc, cwd),
              mediaKindFromPath(classifiedSrc),
            )
          ) {
            candidate = authoredSrc;
          }
        }
      } else if (
        node.tagName === "code" &&
        !inPre &&
        !inAnchor &&
        (!userMessage || node.properties?.dataInlineCode !== undefined)
      ) {
        candidate = inlineCodeFilePathCandidate(labelText(node));
      }
      let resolved = candidate ? resolveMarkdownFileLink(candidate, cwd, cwd, homeDirectory) : null;
      // Chat shows inline and prose `C:\x` as written on a host that cannot open drive paths.
      if (
        (node.tagName === "code" || node.properties?.dataBareDrivePath !== undefined) &&
        windowsDrivePaths === false &&
        resolved &&
        isWindowsDrivePath(resolved.position.path)
      ) {
        resolved = null;
      }
      if (candidate && resolved) {
        // A descriptive link label is the link itself; path, empty, and image-only labels are chips.
        if (node.tagName === "a" && !isMarkdownFileLinkLabel(labelText(node), candidate)) {
          node.children?.forEach((child) => visit(child, inPre, false, true, rawBreak));
        } else if (node.tagName === "img" && inAnchor) {
          // A chip inside a link would nest links, so ChatMarkdown shows the alt text instead.
          text += String(node.properties?.alt ?? "") || fileBasename(resolved.position.path);
        } else text += fileLinkLabel(resolved.position, parentSuffixes);
        return;
      }
    }
    // Text only screen readers get, such as the footnotes heading, is not shown, so find skips it.
    const { className } = node.properties ?? {};
    if (Array.isArray(className) && className.includes("sr-only")) return;
    const template = artifactTemplateFromHastProperties(node.properties);
    if (template) {
      flush();
      segments.push(
        template.displayName,
        codexArtifactTemplatePresentationLabel(template.artifactKind),
      );
      return;
    }
    const block = THREAD_FIND_BLOCK_TAGS.has(node.tagName ?? "");
    if (block) flush();
    if (node.type === "text" || (userMessage && node.type === "raw")) {
      let value = node.value ?? "";
      if (inlineSkills) {
        let cursor = 0;
        let rendered = "";
        for (const { start, end, skill } of matchInlineSkills(value, skills)) {
          rendered += value.slice(cursor, start) + formatProviderSkillDisplayName(skill);
          cursor = end;
        }
        value = rendered + value.slice(cursor);
      }
      const mode = rawBreak || (recoveredParagraphHtml.has(node) ? "p" : false);
      if (mode && node.type === "raw") {
        const [first, ...rest] = value.split(/\r\n|\r|\n/);
        text += first!;
        for (const line of rest) breakLine(mode === "p" ? line.replace(/^[ \t]+/, "") : line);
      } else text += inPre ? value : value.replace(/\r\n|\r|\n/g, " ");
    }
    const renderSkills =
      node.tagName === "code" || node.tagName === "a"
        ? false
        : inlineSkills ||
          node.tagName === "p" ||
          node.tagName === "li" ||
          node.tagName === "th" ||
          node.tagName === "td";
    // Footnote and recovered over-indented <li> nodes skip direct-child breakLines in wordsHast.ts.
    const isLi =
      userMessage &&
      node.tagName === "li" &&
      !recoveredListItems.has(node) &&
      !String(node.properties?.id ?? "").startsWith("user-content-fn-");
    const childBreak =
      (userMessage && (node.tagName === "p" || node.tagName === "h1" || node.tagName === "h2")) ||
      (rawBreak && !block)
        ? "p"
        : false;
    node.children?.forEach((child, i, children) => {
      const [prev, next] = [children[i - 1], children[i + 1]];
      if (isLi && child.type === "text" && child.value === "\n" && isInline(prev) && isInline(next))
        if (listItemHtml.has(prev) || listItemHtml.has(next)) return breakLine();
      visit(
        child,
        inPre || node.tagName === "pre",
        renderSkills,
        inAnchor || node.tagName === "a",
        isLi ? (listItemHtml.has(child) ? "li" : "p") : childBreak,
      );
      if (child.type === "element") trimFloor = text.length;
    });
    if (block) flush();
  };
  visit(tree);
  flush();
  return segments;
}

// Rendering adds text for entities, percent escapes, footnote numbers and citations. `#L1C2-L3C4`
// shows `L1–3`, and an unquoted HTML attribute can end at a plain space.
const ADDS_TEXT =
  /&(?:#|[a-z])|%[0-9a-f]{2}|\[\^|t3-citation:|#L\d+(?:C\d+)?[-\u2013]L?\d+C\d|<(?:a|img)\s[^<>]*=\s*[^\s"'<>]/i;
const foldMarks = (text: string) =>
  foldThreadSearchCase(text.normalize("NFD")).replace(/\p{M}+/gu, "");
/** The words, with `|` between them where rendering may hide text: anywhere but at plain spaces. */
const sourceWords = (text: string) =>
  `|${foldMarks(text)
    .replace(/[\t ]+/g, " ")
    .replace(/[^\p{L}\p{N}]{2,}|[^\p{L}\p{N} ]/gu, "|")}|`;

/** The words of a message's Markdown source, or `undefined` where rendering adds other text. */
export function threadFindSourceWords(
  {
    role,
    text,
    context,
  }: Pick<OrchestrationV2ConversationMessage, "text" | "context"> & {
    readonly role: "user" | "assistant";
  },
  skills: readonly InlineSkill[],
): string | undefined {
  const addsText =
    // An empty reply shows a fallback, and a skill mention shows the skill's name.
    text.trim() === "" ||
    (skills.length > 0 && /\p{Sc}/u.test(text)) ||
    ADDS_TEXT.test(text) ||
    hasCodexDirectiveMarker(text) ||
    (role === "user" && !context && upgradeLegacyContextMessage(text).text !== text);
  return addsText ? undefined : sourceWords(text);
}

/**
 * Tells from {@link threadFindSourceWords} whether the rendered text can hold `query`, so a search
 * parses only those messages. Otherwise rendering only drops text, and never part of a word or just
 * a plain space. So each rendered word is part of a source word, or is joined from source words
 * with more than a plain space beside them where they meet, as in `[foo](url "title")**bar**`.
 */
export function threadFindSourceFilter(query: string, folders: readonly (string | undefined)[]) {
  // A file chip can show the names of parent folders.
  const folderWords = sourceWords(folders.join("|"));
  const queryWords = (foldMarks(query).match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    // It also turns `:12:3` into `L12:C3`.
    (word) => !/^[lc](?:\d|$)/.test(word),
  );
  return (words: string) => {
    const has = (part: string) => words.includes(part) || folderWords.includes(part);
    return queryWords.every((word) => {
      if (has(word)) return true;
      const joins = new Set<number>();
      for (let end = 1; end < word.length && has(word.slice(0, end)); end++)
        if (has(`${word.slice(0, end)}|`)) joins.add(end);
      for (const start of joins) {
        if (has(`|${word.slice(start)}`)) return true;
        for (let end = start + 1; end < word.length && has(`|${word.slice(start, end)}`); end++)
          if (has(`|${word.slice(start, end)}|`)) joins.add(end);
      }
      return false;
    });
  };
}

/** Plans render `$skill` tokens literally (no skill chips), so they are indexed as written. */
export function searchablePlanSegments(
  markdown: string,
  cwd?: string,
  theme?: "dark" | "light",
  windowsDrivePaths?: boolean,
  homeDirectory?: string,
): readonly string[] {
  return [
    proposedPlanTitle(markdown) ?? "Proposed plan",
    ...markdownThreadFindText(stripDisplayedPlanMarkdown(markdown), {
      cwd,
      theme,
      windowsDrivePaths,
      homeDirectory,
    }),
  ];
}

export function searchableMessageSegments(
  message: Pick<OrchestrationV2ConversationMessage, "role" | "text" | "streaming" | "context"> & {
    /** From `send_to_user`: chat shows insight blocks and question fences in it as written. */
    readonly sent?: boolean;
  },
  cwd?: string,
  skills: readonly InlineSkill[] = [],
  theme?: "dark" | "light",
  windowsDrivePaths?: boolean,
  homeDirectory?: string,
): readonly string[] | null {
  if (message.role === "user") {
    // Clients hide this prompt, so find must not match text nobody can see.
    if (isAttachmentOnlyBootstrapPrompt(message.text)) return [];
    const text = withoutAskInstruction(
      message.context ? message.text : upgradeLegacyContextMessage(message.text).text,
    );
    return markdownThreadFindText(text, {
      userMessage: true,
      cwd,
      skills,
      theme,
      windowsDrivePaths,
      homeDirectory,
    });
  }
  if (message.role !== "assistant") return null;
  const text =
    !message.streaming && message.text.trim().length === 0 ? "(empty response)" : message.text;
  return markdownThreadFindText(message.sent ? text : blankCodexQuestionFences(text), {
    cwd,
    skills,
    lineBreaks: shouldPreserveAssistantLineBreaks(message.text),
    renderInsights: !message.sent,
    theme,
    windowsDrivePaths,
    homeDirectory,
  });
}
