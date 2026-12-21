import type { ComposerContextRecord, EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  composerChipSizeSuffix,
  contextChipIcon,
  contextChipPresentation,
  contextRecordFileName,
  type ContextChipIconRef,
  UNAVAILABLE_CONTEXT_CHIP_PRESENTATION,
} from "./composerChipPresentation";
import type { MessageResolver } from "../i18n/messages";
import { formatComposerModelMention } from "@t3tools/client-runtime/composer-model-mentions";
import type {
  SelectableMarkdownModel,
  SelectableMarkdownSkill,
} from "../native/SelectableMarkdownText.types";
import {
  formatComposerContextHref,
  parseComposerContextHref,
} from "@t3tools/shared/composerContextReferences";
import { hasThreadLinks, parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import {
  assistantCitationLabel,
  parseAssistantCitationHref,
} from "@t3tools/shared/assistantCitations";
import { INLINE_CODE_FILE_LINK_REGEX } from "@t3tools/shared/markdownLinks";
import { matchInlineSkills } from "@t3tools/shared/inlineSkills";

export function enrichedContextLinkPresentation(
  href: string,
  records?: ReadonlyArray<ComposerContextRecord>,
  resolve?: MessageResolver,
  locale?: string,
): { accent?: string; icon: ContextChipIconRef; label?: string } | undefined {
  const citation = parseAssistantCitationHref(href);
  if (citation) {
    const presentation = contextChipPresentation("response");
    return {
      accent: presentation.accent,
      icon: contextChipIcon(presentation, ""),
      label: assistantCitationLabel(citation),
    };
  }
  const reference = parseComposerContextHref(href);
  if (!reference) return undefined;
  const record = records?.find((candidate) => candidate.contextId === reference.contextId);
  // A saved key is named by the message's text, not by a context record.
  const presentation =
    records && !record && reference.kind !== "secret"
      ? UNAVAILABLE_CONTEXT_CHIP_PRESENTATION
      : contextChipPresentation(reference.kind, record);
  const size = composerChipSizeSuffix(record, resolve, locale);
  return {
    ...(presentation.accent ? { accent: presentation.accent } : {}),
    icon: contextChipIcon(presentation, contextRecordFileName(record)),
    ...(record && size ? { label: `${record.label} · ${size}` } : {}),
  };
}

export function enrichedThreadLinkPresentation(
  href: string,
): { accent?: string; icon: ContextChipIconRef } | undefined {
  if (!parseThreadLinkHref(href)) return undefined;
  const presentation = contextChipPresentation("thread");
  return {
    ...(presentation.accent ? { accent: presentation.accent } : {}),
    icon: contextChipIcon(presentation, ""),
  };
}

export interface ThreadChipTarget {
  readonly href: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly link: boolean;
}

export function threadChipTargets(
  environmentId: EnvironmentId,
  markdown: string,
  records?: ReadonlyArray<ComposerContextRecord>,
): ReadonlyArray<ThreadChipTarget> {
  const targets = new Map<string, ThreadChipTarget>();
  if (hasThreadLinks(markdown)) {
    for (const [, href = ""] of markdown.matchAll(/\]\(<?(t3-thread:\/\/v[12]\/[^\s>)]+)>?\)/g)) {
      const link = parseThreadLinkHref(href);
      if (link) {
        targets.set(href, {
          href,
          environmentId: link.environmentId ?? environmentId,
          threadId: link.threadId,
          link: true,
        });
      }
    }
  }
  for (const record of records ?? []) {
    if (record.kind !== "thread" || !("threadId" in record)) continue;
    const href = formatComposerContextHref("thread", record.contextId);
    targets.set(href, {
      href,
      environmentId: record.environmentId,
      threadId: record.threadId,
      link: false,
    });
  }
  return [...targets.values()];
}

export function enrichedLinkVariantPattern(url: string) {
  return `^${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
}

export const ENRICHED_INLINE_FILE_LINK_REGEX = INLINE_CODE_FILE_LINK_REGEX;

const LEADING_SLASH_SKILL_HREF_PREFIX = "t3-slash-skill://v1/";
const LEADING_PARAGRAPH_PREFIX = /^(?:[ \t]*\r?\n)*[ ]{0,3}$/;

/** Synthetic link URL for a leading slash skill, so native markdown can render it as a chip. */
export function formatLeadingSlashSkillHref(rawText: string): string {
  return `${LEADING_SLASH_SKILL_HREF_PREFIX}${encodeURIComponent(rawText)}`;
}

/** The original `/skill` text from a synthetic link URL, or undefined for any other URL. */
export function parseLeadingSlashSkillHref(url: string): string | undefined {
  if (!url.startsWith(LEADING_SLASH_SKILL_HREF_PREFIX)) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.slice(LEADING_SLASH_SKILL_HREF_PREFIX.length));
  } catch {
    return undefined;
  }
  return decoded.startsWith("/") && decoded.length > 1 ? decoded : undefined;
}

/**
 * Rewrites a user prompt's opening `/skill` into an explicit markdown link with a synthetic URL.
 * Native markdown only recognizes links, not a leading slash, and the rewrite stays limited to the
 * opening paragraph so slash text in later paragraphs, lists, quotes and code stays literal.
 */
export function rewriteLeadingSlashSkillForMarkdown(
  markdown: string,
  skills?: ReadonlyArray<SelectableMarkdownSkill>,
): string {
  if (!skills?.length) return markdown;
  const inlineSkills = skills.map((skill) => ({
    name: skill.name,
    ...(skill.displayName ? { displayName: skill.displayName } : {}),
  }));
  for (const match of matchInlineSkills(markdown, inlineSkills, { leadingSlash: true })) {
    if (!match.rawText.startsWith("/")) continue;
    if (!LEADING_PARAGRAPH_PREFIX.test(markdown.slice(0, match.start))) continue;
    const escaped = match.rawText.replace(/[\\[\]]/g, "\\$&");
    const replacement = `[${escaped}](${formatLeadingSlashSkillHref(match.rawText)})`;
    return markdown.slice(0, match.start) + replacement + markdown.slice(match.end);
  }
  return markdown;
}

/** Restores synthetic slash-skill markdown links in copied text back to their original `/skill`. */
export function restoreLeadingSlashSkillLinks(text: string): string {
  return text.replace(
    /\[([^\]]*)\]\((?:<)?(t3-slash-skill:\/\/v1\/[^)\s>]+)(?:>)?\)/g,
    (link, _label: string, url: string) => parseLeadingSlashSkillHref(url) ?? link,
  );
}

export function enrichedSkillLinkRegex(skills?: ReadonlyArray<SelectableMarkdownSkill>) {
  const names = [...new Set(skills?.map((skill) => skill.name) ?? [])].filter(Boolean);
  if (names.length === 0) return null;
  names.sort((a, b) => b.length - a.length);
  const alternatives = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const body = `(?:${alternatives.join("|")})`;
  return new RegExp(`(?<![A-Za-z0-9_-])(?<!\\p{Sc})\\p{Sc}${body}(?![A-Za-z0-9_-])`, "u");
}

export function enrichedSkillReference(
  url: string,
  skills?: ReadonlyArray<SelectableMarkdownSkill>,
) {
  const dollarMatch = /^\p{Sc}(.+)$/u.exec(url);
  if (dollarMatch) {
    return skills?.find((skill) => skill.name === dollarMatch[1]);
  }
  const rawText = parseLeadingSlashSkillHref(url);
  if (!rawText) return undefined;
  const name = rawText.slice(1);
  const exact = skills?.find((skill) => skill.name === name);
  if (exact) return exact;
  const lower = name.toLowerCase();
  return skills?.find((skill) => skill.name.toLowerCase() === lower);
}

/** What a skill chip copies: the original `/skill` text, or `$name` for `$skill` chips. */
export function enrichedSkillCopyText(url: string, skill: SelectableMarkdownSkill): string {
  return parseLeadingSlashSkillHref(url) ?? `$${skill.name}`;
}

export function enrichedSkillInstructionsPath(skill: SelectableMarkdownSkill) {
  return skill.path && !/^[a-z][a-z\d+.-]*:\/\//i.test(skill.path) ? skill.path : undefined;
}

export function buildEnrichedModelReferences(
  providers: ReadonlyArray<{
    readonly instanceId: string;
    readonly driver: string;
    readonly displayName?: string | undefined;
    readonly iconUrl?: string | undefined;
    readonly models: ReadonlyArray<{
      readonly slug: string;
      readonly name: string;
      readonly subProvider?: string | undefined;
    }>;
  }>,
  sources?: ReadonlySet<string>,
): ReadonlyArray<SelectableMarkdownModel> {
  return providers.flatMap((provider) =>
    provider.models
      .filter(
        (model) =>
          !sources || sources.has(formatComposerModelMention(provider.instanceId, model.slug)),
      )
      .map((model) => {
        const qualifier = model.subProvider?.trim();
        const label = qualifier
          ? model.name
              .replace(
                new RegExp(
                  `^${qualifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*[.:/-]\\s*|\\s+)`,
                  "iu",
                ),
                "",
              )
              .trim() || model.name
          : model.name;
        return {
          source: formatComposerModelMention(provider.instanceId, model.slug),
          label,
          providerLabel: qualifier || provider.displayName || provider.instanceId,
          driver: provider.driver,
          iconUrl: provider.iconUrl,
        };
      }),
  );
}

export function enrichedModelLinkRegex(models?: ReadonlyArray<SelectableMarkdownModel>) {
  if (!models?.length) return null;
  const alternatives = models
    .map((model) => model.source)
    .sort((a, b) => b.length - a.length)
    .map((source) => source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // LRM and RLM can open a paragraph whose first word runs against the text direction.
  return new RegExp(
    `(?<![^\\s,(\\["'\\u200E\\u200F])(?:${alternatives.join("|")})(?=$|[\\s,"']|[.;:!?\\)\\]]+(?=$|[\\s,"']))`,
    "u",
  );
}

export function enrichedModelReference(
  source: string,
  models?: ReadonlyArray<SelectableMarkdownModel>,
) {
  return models?.find((model) => model.source === source);
}

export function enrichedModelDetails(model: SelectableMarkdownModel) {
  return `${model.providerLabel}\n${model.source}`;
}

export function enrichedTextLinkRegex(
  skills?: ReadonlyArray<SelectableMarkdownSkill>,
  models?: ReadonlyArray<SelectableMarkdownModel>,
) {
  const patterns = [enrichedSkillLinkRegex(skills), enrichedModelLinkRegex(models)]
    .filter((pattern) => pattern !== null)
    .map((pattern) => `(?:${pattern.source})`);
  return patterns.length ? new RegExp(patterns.join("|"), "u") : null;
}
