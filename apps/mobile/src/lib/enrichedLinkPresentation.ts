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
import { INLINE_CODE_FILE_LINK_REGEX } from "@t3tools/shared/markdownLinks";

export function enrichedContextLinkPresentation(
  href: string,
  records?: ReadonlyArray<ComposerContextRecord>,
  resolve?: MessageResolver,
  locale?: string,
): { accent?: string; icon: ContextChipIconRef; label?: string } | undefined {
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

export function enrichedSkillLinkRegex(skills?: ReadonlyArray<SelectableMarkdownSkill>) {
  const names = [...new Set(skills?.map((skill) => skill.name) ?? [])].filter(Boolean);
  if (names.length === 0) return null;
  names.sort((a, b) => b.length - a.length);
  const alternatives = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(
    `(?<![A-Za-z0-9_-])(?<!\\p{Sc})\\p{Sc}(?:${alternatives.join("|")})(?![A-Za-z0-9_-])`,
    "u",
  );
}

/** `skillCommand` is the `/name` its own message ran as a skill; no other link is read as one. */
export function enrichedSkillReference(
  url: string,
  skills?: ReadonlyArray<SelectableMarkdownSkill>,
  skillCommand?: string,
) {
  const name = url === skillCommand ? url.slice(1) : /^\p{Sc}(.+)$/u.exec(url)?.[1];
  return name ? skills?.find((skill) => skill.name === name) : undefined;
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
  /** `skillCommandLinkPattern` for a message that ran its leading `/name` as a skill. */
  skillCommandPattern?: string | null,
) {
  const patterns = [
    skillCommandPattern,
    enrichedSkillLinkRegex(skills)?.source,
    enrichedModelLinkRegex(models)?.source,
  ]
    .filter((pattern) => pattern != null)
    .map((pattern) => `(?:${pattern})`);
  return patterns.length ? new RegExp(patterns.join("|"), "u") : null;
}
