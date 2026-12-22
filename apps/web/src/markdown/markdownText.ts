import { decodeHTMLStrict } from "entities";
import {
  codexArtifactTemplatePresentationLabel,
  resolveCodexArtifactTemplate,
} from "@t3tools/shared/codexArtifactTemplates";
import {
  codexFileCitationMarkdown,
  resolveCodexFileCitationLink,
} from "@t3tools/shared/codexFileCitations";
import { CODEX_QUESTION_MARKER } from "@t3tools/shared/codexQuestionBlocks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";

import { blankCodexQuestions, codexDirectiveSources, type CodexDirectiveSource } from "./wordsHast";

const CODEX_DIRECTIVE = /:codex-file-citation|:codex-followup|::artifact-template/;

/** Replaces each directive with what `replacement` returns for it; undefined keeps it. */
function replaceDirectives(
  markdown: string,
  replacement: (directive: CodexDirectiveSource) => string | undefined,
): string {
  if (!CODEX_DIRECTIVE.test(markdown)) return markdown;
  const directives = codexDirectiveSources(markdown).sort(
    (left, right) => left.start - right.start,
  );
  let next = 0;
  // Renders markdown[from, to) in one pass; nested directives start after their parent and render first.
  const render = (from: number, to: number): string => {
    const chunks: string[] = [];
    let cursor = from;
    while (next < directives.length && directives[next]!.start < to) {
      const directive = directives[next++]!;
      chunks.push(markdown.slice(cursor, directive.start));
      const written = render(directive.start, directive.end);
      const delta = written.length - (directive.end - directive.start);
      const labelOffset = markdown.indexOf("[", directive.start) + 1 - directive.start;
      const label =
        labelOffset > 0
          ? written.slice(labelOffset, labelOffset + directive.label.length + delta)
          : "";
      chunks.push(replacement({ ...directive, label }) ?? written);
      cursor = directive.end;
    }
    chunks.push(markdown.slice(cursor, to));
    return chunks.join("");
  };
  return render(0, markdown.length);
}

/** A file citation as the Markdown link it shows as, and a follow-up as its label. */
function inlineDirectiveMarkdown(directive: CodexDirectiveSource): string | undefined {
  if (directive.name === "codex-file-citation") {
    const citation = directive.inLink ? null : resolveCodexFileCitationLink(directive.attributes);
    return citation ? codexFileCitationMarkdown(citation) : undefined;
  }
  if (directive.name === "codex-followup") {
    return directive.attributes.prompt?.trim() && directive.label.trim()
      ? directive.label
      : undefined;
  }
  return undefined;
}

export function renderCodexInlineDirectivesAsMarkdown(markdown: string): string {
  return replaceDirectives(markdown, inlineDirectiveMarkdown);
}

/**
 * What copying a message writes: inline directives as Markdown, a template as its name, and, in
 * a reply, a question block without its delimiters.
 */
export function renderCodexDirectivesForCopy(
  markdown: string,
  { questions = true }: { questions?: boolean | undefined } = {},
): string {
  const text =
    questions && markdown.includes(CODEX_QUESTION_MARKER)
      ? blankCodexQuestions(markdown, "")
      : markdown;
  return replaceDirectives(text, (directive) => {
    if (directive.name !== "artifact-template") return inlineDirectiveMarkdown(directive);
    const template = resolveCodexArtifactTemplate(directive.attributes);
    return template
      ? `${template.displayName} (${codexArtifactTemplatePresentationLabel(template.artifactKind)})`
      : undefined;
  });
}

/** A link destination as written, with its character references and escapes resolved. */
export function decodeMarkdownLinkEscapes(href: string): string {
  const decoded = href.includes("&") ? decodeHTMLStrict(href) : href;
  return isWindowsAbsolutePath(decoded)
    ? decoded
    : href.replace(
        /\\([!-/:-@[-`{-~])|&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][a-zA-Z\d]*);/g,
        (match, escaped: string | undefined) => escaped ?? decodeHTMLStrict(match),
      );
}
