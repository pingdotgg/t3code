import { directiveFromMarkdown } from "mdast-util-directive";
import { directive } from "micromark-extension-directive";
import {
  markdownLineEnding,
  unicodePunctuation,
  unicodeWhitespace,
} from "micromark-util-character";
import type { Construct, Extension, Tokenizer } from "micromark-util-types";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified, type Processor } from "unified";

import {
  codexArtifactTemplatePresentationLabel,
  resolveCodexArtifactTemplate,
  type CodexArtifactTemplate,
} from "./codexArtifactTemplates.ts";
import { codexFileCitationMarkdown, resolveCodexFileCitationLink } from "./codexFileCitations.ts";
import {
  blankCodexQuestionDelimiters,
  CODEX_QUESTION_MARKER,
  CODEX_QUESTION_NAME,
} from "./codexQuestionBlocks.ts";
import { remarkEndAutolinksAtScriptPunctuation } from "./markdownScriptPunctuationAutolinks.ts";

const COLON = 58;
const DASH = 45;
const UNDERSCORE = 95;
const CODEX_FILE_CITATION_NAME = "codex-file-citation";
const CODEX_FOLLOW_UP_NAME = "codex-followup";
const CODEX_ARTIFACT_TEMPLATE_NAME = "artifact-template";
// Starts both inline names, so most replies are searched once for them.
const INLINE_DIRECTIVE_PREFIX = ":codex-f";

interface MarkdownPosition {
  readonly start: { readonly offset?: number };
  readonly end: { readonly offset?: number };
}

interface MarkdownAstNode {
  type?: string;
  name?: string;
  value?: string;
  url?: string;
  attributes?: Readonly<Record<string, string | null>>;
  position?: MarkdownPosition;
  data?: {
    codexArtifactTemplate?: CodexArtifactTemplate;
    codexFileCitationMarkdown?: string;
    codexFollowUp?: true;
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
  children?: MarkdownAstNode[];
}

interface MarkdownFile {
  readonly value: unknown;
}

export type CodexArtifactTemplateMarkdownSegment =
  | { readonly kind: "markdown"; readonly markdown: string; readonly sourceOffset: number }
  | {
      readonly kind: "artifact-template";
      readonly sourceOffset: number;
      readonly template: CodexArtifactTemplate;
    };

function asConstruct(value: Construct | Construct[] | undefined, label: string): Construct {
  const construct = Array.isArray(value) ? value[0] : value;
  if (!construct) throw new Error(`Missing ${label} directive construct`);
  return construct;
}

function directiveNameEnds(code: number | null): boolean {
  return (
    code === null ||
    markdownLineEnding(code) ||
    unicodeWhitespace(code) ||
    (unicodePunctuation(code) && code !== DASH && code !== UNDERSCORE)
  );
}

function directiveNameGate(markerCount: number, name: string): Construct {
  const tokenize: Tokenizer = (effects, ok, nok) => {
    let markerIndex = 0;
    let nameIndex = 0;

    return marker;

    function marker(code: number | null) {
      if (code !== COLON) return nok(code);
      if (markerIndex === 0) effects.enter("data");
      effects.consume(code);
      markerIndex += 1;
      return markerIndex === markerCount ? nameCharacter : marker;
    }

    function nameCharacter(code: number | null) {
      if (code !== name.charCodeAt(nameIndex)) return nok(code);
      effects.consume(code);
      nameIndex += 1;
      return nameIndex === name.length ? afterName : nameCharacter;
    }

    function afterName(code: number | null) {
      effects.exit("data");
      return directiveNameEnds(code) ? ok(code) : nok(code);
    }
  };

  return { partial: true, tokenize };
}

function restrictedDirective(construct: Construct, markerCount: number, name: string): Construct {
  const gate = directiveNameGate(markerCount, name);
  return {
    ...construct,
    tokenize(effects, ok, nok) {
      return effects.check(gate, construct.tokenize.call(this, effects, ok, nok), nok);
    },
  };
}

function leafDirectiveConstruct(genericSyntax: Extension): Construct {
  const flowDirectives = genericSyntax.flow?.[COLON];
  const leafDirective = Array.isArray(flowDirectives)
    ? flowDirectives.find((construct) => construct.concrete !== true)
    : flowDirectives;
  if (!leafDirective)
    throw new Error(`Missing ${CODEX_ARTIFACT_TEMPLATE_NAME} directive construct`);
  return leafDirective;
}

function codexDirectiveSyntax(): Extension {
  const genericSyntax = directive();
  const textDirective = asConstruct(genericSyntax.text?.[COLON], CODEX_FILE_CITATION_NAME);
  const leafDirective = leafDirectiveConstruct(genericSyntax);

  return {
    text: {
      [COLON]: [
        restrictedDirective(textDirective, 1, CODEX_FILE_CITATION_NAME),
        restrictedDirective(textDirective, 1, CODEX_FOLLOW_UP_NAME),
      ],
    },
    flow: {
      [COLON]: restrictedDirective(leafDirective, 2, CODEX_ARTIFACT_TEMPLATE_NAME),
    },
  };
}

const CODEX_DIRECTIVE_SYNTAX = codexDirectiveSyntax();
const CODEX_DIRECTIVE_FROM_MARKDOWN = directiveFromMarkdown();

function sourceForNode(node: MarkdownAstNode, source: string): string {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? "" : source.slice(start, end);
}

function textContent(node: MarkdownAstNode): string {
  return node.value ?? (node.children ?? []).map(textContent).join("");
}

function sourceForDirective(node: MarkdownAstNode, source: string, marker: ":" | "::"): string {
  const prefix = `${marker}${node.name ?? ""}`;
  const slicedSource = sourceForNode(node, source);
  if (slicedSource.startsWith(prefix)) return slicedSource;

  const label = node.children?.length ? `[${textContent(node)}]` : "";
  const attributes = Object.entries(node.attributes ?? {}).map(([name, value]) =>
    value === null ? name : `${name}=${JSON.stringify(value)}`,
  );
  return `${prefix}${label}${attributes.length === 0 ? "" : `{${attributes.join(" ")}}`}`;
}

function restoreTextDirective(node: MarkdownAstNode, source: string): void {
  node.type = "text";
  node.value = sourceForDirective(node, source, ":");
  delete node.name;
  delete node.attributes;
  delete node.url;
  delete node.data;
  delete node.children;
}

function restoreLeafDirective(node: MarkdownAstNode, source: string): void {
  const value = sourceForDirective(node, source, "::");
  node.type = "paragraph";
  node.children = [
    { type: "text", value, ...(node.position === undefined ? {} : { position: node.position }) },
  ];
  delete node.name;
  delete node.attributes;
  delete node.value;
  delete node.url;
  delete node.data;
}

function renderFileCitation(node: MarkdownAstNode, source: string, insideLink: boolean): void {
  const citation = resolveCodexFileCitationLink(node.attributes);
  if (!citation || insideLink) {
    restoreTextDirective(node, source);
    return;
  }

  node.type = "link";
  node.url = citation.href;
  node.children = [{ type: "text", value: citation.label }];
  node.data = { codexFileCitationMarkdown: codexFileCitationMarkdown(citation) };
  delete node.name;
  delete node.attributes;
  delete node.value;
}

function renderFollowUp(node: MarkdownAstNode, source: string): void {
  if (!node.attributes?.prompt?.trim() || !textContent(node).trim()) {
    restoreTextDirective(node, source);
    return;
  }

  node.data = { codexFollowUp: true, hName: "span" };
  delete node.name;
  delete node.attributes;
}

function renderArtifactTemplate(node: MarkdownAstNode, source: string): void {
  const template = resolveCodexArtifactTemplate(node.attributes);
  if (!template) {
    restoreLeafDirective(node, source);
    return;
  }

  node.type = "paragraph";
  node.children = [];
  node.data = {
    codexArtifactTemplate: template,
    hName: "div",
    hProperties: {
      dataCodexArtifactTemplate: "true",
      dataArtifactKind: template.artifactKind,
      dataDisplayName: template.displayName,
      ...(template.galleryKind === undefined ? {} : { dataGalleryKind: template.galleryKind }),
      dataSkillDirectory: template.skillDirectory,
      dataSkillName: template.skillName,
    },
  };
  delete node.name;
  delete node.attributes;
  delete node.value;
  delete node.url;
}

function transformCodexDirectives(node: MarkdownAstNode, source: string, insideLink = false): void {
  if (node.type === "textDirective" && node.name === CODEX_FILE_CITATION_NAME) {
    renderFileCitation(node, source, insideLink);
    return;
  }
  if (node.type === "textDirective" && node.name === CODEX_FOLLOW_UP_NAME) {
    renderFollowUp(node, source);
  }
  if (node.type === "leafDirective" && node.name === CODEX_ARTIFACT_TEMPLATE_NAME) {
    renderArtifactTemplate(node, source);
    return;
  }

  const childrenInsideLink = insideLink || node.type === "link" || node.type === "linkReference";
  for (const child of node.children ?? []) {
    transformCodexDirectives(child, source, childrenInsideLink);
  }
}

const hasCodexDirectiveMarker = (markdown: string) =>
  markdown.includes(`:${CODEX_FILE_CITATION_NAME}`) ||
  markdown.includes(`:${CODEX_FOLLOW_UP_NAME}`) ||
  markdown.includes(`::${CODEX_ARTIFACT_TEMPLATE_NAME}`);

// Remark consumes one leading BOM and excludes it from AST offsets, so the
// transform slices a once-stripped source and matches shift back past the BOM.
const bomLength = (markdown: string) => (markdown.startsWith("\uFEFF") ? 1 : 0);

function attachCodexDirectives(this: Processor) {
  const data = this.data();
  const micromarkExtensions = data.micromarkExtensions ?? (data.micromarkExtensions = []);
  const fromMarkdownExtensions = data.fromMarkdownExtensions ?? (data.fromMarkdownExtensions = []);
  micromarkExtensions.push(CODEX_DIRECTIVE_SYNTAX);
  fromMarkdownExtensions.push(CODEX_DIRECTIVE_FROM_MARKDOWN);

  return (tree: unknown, file: MarkdownFile) => {
    if (typeof file.value === "string" && !hasCodexDirectiveMarker(file.value)) return;
    const source = String(file.value);
    transformCodexDirectives(tree as MarkdownAstNode, source.slice(bomLength(source)));
  };
}

export const remarkCodexDirectives = attachCodexDirectives;

const directiveParser = unified().use(remarkParse).use(remarkCodexDirectives).freeze();
const gfmDirectiveParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkEndAutolinksAtScriptPunctuation)
  .use(remarkCodexDirectives)
  .freeze();

const questionProbeParser = unified()
  .use(remarkParse)
  .use(function (this: Processor) {
    const data = this.data();
    (data.micromarkExtensions ??= []).push({
      flow: {
        [COLON]: restrictedDirective(leafDirectiveConstruct(directive()), 2, CODEX_QUESTION_NAME),
      },
    });
    (data.fromMarkdownExtensions ??= []).push(CODEX_DIRECTIVE_FROM_MARKDOWN);
  })
  .freeze();

function questionProbeIds(probe: string) {
  const ids: Array<string | null | undefined> = [];
  const visit = (node: MarkdownAstNode) => {
    if (node.type === "leafDirective") ids.push(node.attributes?.probe);
    node.children?.forEach(visit);
  };
  visit(questionProbeParser.parse(probe) as MarkdownAstNode);
  return ids;
}

/** An assistant reply with the delimiters of its Codex question blocks blanked. */
export function blankCodexQuestions(markdown: string): string {
  return markdown.includes(CODEX_QUESTION_MARKER)
    ? blankCodexQuestionDelimiters(markdown, questionProbeIds)
    : markdown;
}

function parseCodexMarkdown(markdown: string, gfm = false): MarkdownAstNode {
  const parser = gfm ? gfmDirectiveParser : directiveParser;
  return parser.runSync(parser.parse(markdown), {
    value: markdown,
  }) as MarkdownAstNode;
}

interface DirectiveMatch {
  readonly start: number;
  readonly end: number;
  readonly markdown?: string;
  readonly template?: CodexArtifactTemplate;
  readonly labelRange?: readonly [start: number, end: number];
}

function collectDirectiveMatches(node: MarkdownAstNode, matches: DirectiveMatch[], shift: number) {
  const at = (offset?: number) => (offset === undefined ? undefined : offset + shift);
  const start = at(node.position?.start.offset);
  const end = at(node.position?.end.offset);
  if (start !== undefined && end !== undefined) {
    if (node.data?.codexFileCitationMarkdown !== undefined) {
      matches.push({ start, end, markdown: node.data.codexFileCitationMarkdown });
      return;
    }
    if (node.data?.codexArtifactTemplate !== undefined) {
      matches.push({ start, end, template: node.data.codexArtifactTemplate });
      return;
    }
    const labelStart = at(node.children?.[0]?.position?.start.offset);
    const labelEnd = at(node.children?.at(-1)?.position?.end.offset);
    if (node.data?.codexFollowUp && labelStart !== undefined && labelEnd !== undefined) {
      matches.push({ start, end, labelRange: [labelStart, labelEnd] });
      return;
    }
  }
  for (const child of node.children ?? []) collectDirectiveMatches(child, matches, shift);
}

function renderDirectiveMatches(
  markdown: string,
  replacementFor: (match: DirectiveMatch) => string | undefined,
  renderLabel = (label: string) => label,
  gfm = false,
): string {
  const matches: DirectiveMatch[] = [];
  collectDirectiveMatches(parseCodexMarkdown(markdown, gfm), matches, bomLength(markdown));
  const chunks: string[] = [];
  let cursor = 0;
  for (const match of matches.sort((left, right) => left.start - right.start)) {
    const replacement = match.labelRange
      ? renderLabel(markdown.slice(...match.labelRange))
      : replacementFor(match);
    if (replacement !== undefined) {
      chunks.push(markdown.slice(cursor, match.start), replacement);
      cursor = match.end;
    }
  }
  chunks.push(markdown.slice(cursor));
  return chunks.join("");
}

/**
 * `gfm` parses as chat does. Native mobile renderers read a GFM footnote's indented continuation
 * as code, so they keep CommonMark and leave a directive there as written. `questions` is for
 * assistant replies: elsewhere a question block's delimiters are text someone wrote.
 */
export function renderCodexInlineDirectivesAsMarkdown(
  markdown: string,
  { gfm = false, questions = false }: { gfm?: boolean; questions?: boolean } = {},
): string {
  if (questions) markdown = blankCodexQuestions(markdown);
  if (
    !markdown.includes(INLINE_DIRECTIVE_PREFIX) ||
    (!markdown.includes(`:${CODEX_FILE_CITATION_NAME}`) &&
      !markdown.includes(`:${CODEX_FOLLOW_UP_NAME}`))
  ) {
    return markdown;
  }

  return renderDirectiveMatches(
    markdown,
    (match) => match.markdown,
    (label) =>
      label
        .replace(/^( {0,3})#(?=#{0,5}(?:[ \t\r\n]|$))/, "$1\\#")
        .replace(/^( {0,3})([-*_])(?=(?:[ \t]*\2){2,}[ \t]*$)/, "$1\\$2"),
    gfm,
  );
}

export function renderCodexDirectivesForCopy(markdown: string): string {
  if (!hasCodexDirectiveMarker(markdown)) return markdown;

  return renderDirectiveMatches(markdown, (match) => {
    if (match.markdown !== undefined) return match.markdown;
    if (match.template === undefined) return undefined;
    return `${match.template.displayName} (${codexArtifactTemplatePresentationLabel(match.template.artifactKind)})`;
  });
}

export function splitCodexArtifactTemplateMarkdown(
  markdown: string,
): ReadonlyArray<CodexArtifactTemplateMarkdownSegment> {
  if (!markdown.includes(`::${CODEX_ARTIFACT_TEMPLATE_NAME}`)) {
    return [{ kind: "markdown", markdown, sourceOffset: 0 }];
  }

  const matches: DirectiveMatch[] = [];
  collectDirectiveMatches(parseCodexMarkdown(markdown), matches, bomLength(markdown));
  const templates = matches
    .filter(
      (match): match is DirectiveMatch & { readonly template: CodexArtifactTemplate } =>
        match.template !== undefined,
    )
    .sort((left, right) => left.start - right.start);
  if (templates.length === 0) {
    return [{ kind: "markdown", markdown, sourceOffset: 0 }];
  }

  const segments: CodexArtifactTemplateMarkdownSegment[] = [];
  let cursor = 0;
  for (const match of templates) {
    if (match.start > cursor) {
      segments.push({
        kind: "markdown",
        markdown: markdown.slice(cursor, match.start),
        sourceOffset: cursor,
      });
    }
    segments.push({
      kind: "artifact-template",
      sourceOffset: match.start,
      template: match.template,
    });
    cursor = match.end;
  }
  if (cursor < markdown.length) {
    segments.push({ kind: "markdown", markdown: markdown.slice(cursor), sourceOffset: cursor });
  }
  return segments;
}
