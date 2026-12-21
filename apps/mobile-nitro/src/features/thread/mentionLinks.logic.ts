import {
  collectComposerModelMentions,
  formatComposerModelMention,
} from "@t3tools/client-runtime/composer-model-mentions";
import { skillCommandLinkPattern } from "@t3tools/client-runtime/providerSkills";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";

import { type MarkdownLinkEntry, markdownLinkPill } from "../markdown/markdownDocument.ts";

/** A provider skill a message can name as `$name`. */
export interface MentionSkill {
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly path?: string | undefined;
}

/** The `/name` a user message starts with and its provider ran as `skill`. */
export interface MentionSkillCommand {
  readonly source: string;
  readonly skill: MentionSkill;
}

/**
 * The command a message's renderer can link: null when the rendered `text` spells it again, so a
 * later line or an explicit link to that path is never drawn or opened as the skill.
 */
export function mentionSkillCommand(
  text: string,
  command: MentionSkillCommand | null | undefined,
): MentionSkillCommand | undefined {
  return command && skillCommandLinkPattern(text, command.source) !== null ? command : undefined;
}

/** A model a message names as `model:<instance>/<slug>`. */
export interface MentionModel {
  readonly source: string;
  readonly label: string;
  readonly providerLabel: string;
  readonly driver: string;
}

const SKILL_SIGN = /\p{Sc}[A-Za-z0-9]/u;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// apps/mobile's accents (lib/composerChipPresentation.ts, lib/contextChipIcons.generated.ts).
export const SKILL_CHIP_ACCENT = "#b261be";
// Paths in the markdown module's `icons` folder once scripts/vendor.sh copies apps/mobile's
// `context-chip-icons` there; until then the renderer draws these chips without a glyph.
const SKILL_CHIP_ICON = "context-chip-icons/skill.png";
const MODEL_CHIP_ICON = "context-chip-icons/bot.png";
const PROVIDER_CHIPS: Readonly<Record<string, { readonly accent?: string }>> = {
  claudeAgent: { accent: "#D97757" },
  codex: {},
  cursor: {},
  fx: {},
  kiro: { accent: "#9046FF" },
  muse: { accent: "#0081fb" },
  opencode: {},
  pi: {},
};

/** Whether `text` can hold a `$skill` or a model mention: the cheap test before any state is read. */
export function mentionCandidates(text: string): {
  readonly skills: boolean;
  readonly models: boolean;
} {
  return { skills: SKILL_SIGN.test(text), models: text.includes("model:") };
}

/** The sorted sources of the model mentions in `text`. */
export function mentionedModelSources(text: string): ReadonlyArray<string> {
  return [...new Set(collectComposerModelMentions(text).map((mention) => mention.source))].sort();
}

/** The skills `text` may name, so one message's pattern does not carry the provider's whole list. */
export function mentionedSkills<Skill extends MentionSkill>(
  text: string,
  skills: ReadonlyArray<Skill>,
): ReadonlyArray<Skill> {
  const seen = new Set<string>();
  return skills.filter((skill) => {
    if (skill.name === "" || seen.has(skill.name) || !text.includes(skill.name)) return false;
    seen.add(skill.name);
    return true;
  });
}

/** apps/mobile's buildEnrichedModelReferences for the `sources` a message names. */
export function mentionModels(
  providers: ReadonlyArray<{
    readonly instanceId: string;
    readonly driver: string;
    readonly displayName?: string | undefined;
    readonly models: ReadonlyArray<{
      readonly slug: string;
      readonly name: string;
      readonly subProvider?: string | undefined;
    }>;
  }>,
  sources: ReadonlySet<string>,
): ReadonlyArray<MentionModel> {
  return providers.flatMap((provider) =>
    provider.models
      .filter((model) => sources.has(formatComposerModelMention(provider.instanceId, model.slug)))
      .map((model) => {
        const qualifier = model.subProvider?.trim();
        const label = qualifier
          ? model.name
              .replace(new RegExp(`^${escapeRegExp(qualifier)}(?:\\s*[.:/-]\\s*|\\s+)`, "iu"), "")
              .trim() || model.name
          : model.name;
        return {
          source: formatComposerModelMention(provider.instanceId, model.slug),
          label,
          providerLabel: qualifier || provider.displayName || provider.instanceId,
          driver: provider.driver,
        };
      }),
  );
}

function alternatives(values: ReadonlyArray<string>): string {
  return [...values]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
}

/**
 * apps/mobile's enrichedTextLinkRegex as a pattern both ICU and java.util.regex read: the text
 * the renderer links although no Markdown link wraps it. A match's URL is the matched text.
 */
export function mentionLinkPattern(
  skills: ReadonlyArray<MentionSkill>,
  models: ReadonlyArray<MentionModel>,
  /** The message's text and the skill command it starts with. */
  command?: { readonly text: string; readonly source: string },
): string | null {
  const patterns: string[] = [];
  const commandPattern = command && skillCommandLinkPattern(command.text, command.source);
  if (commandPattern) patterns.push(commandPattern);
  if (skills.length > 0) {
    patterns.push(
      `(?<![A-Za-z0-9_-])(?<!\\p{Sc})\\p{Sc}(?:${alternatives(skills.map((skill) => skill.name))})(?![A-Za-z0-9_-])`,
    );
  }
  if (models.length > 0) {
    // LRM and RLM can open a paragraph whose first word runs against the text direction.
    patterns.push(
      `(?<![^\\s,(\\["'\\u200E\\u200F])(?:${alternatives(models.map((model) => model.source))})(?=$|[\\s,"']|[.;:!?\\)\\]]+(?=$|[\\s,"']))`,
    );
  }
  return patterns.length === 0 ? null : patterns.map((pattern) => `(?:${pattern})`).join("|");
}

export type MentionLinkTarget =
  | { readonly kind: "model"; readonly title: string; readonly details: string }
  | {
      readonly kind: "skill";
      readonly name: string;
      readonly title: string;
      /** The skill's instructions file, which a tap opens; absent for a skill without one. */
      readonly instructionsPath?: string;
    };

/** What a recognised mention's URL names, for its tap and its menu; null for any other link. */
export function mentionLinkTarget(
  url: string,
  skills: ReadonlyArray<MentionSkill>,
  models: ReadonlyArray<MentionModel>,
  command?: MentionSkillCommand,
): MentionLinkTarget | null {
  const model = models.find((candidate) => candidate.source === url);
  if (model !== undefined) {
    return {
      kind: "model",
      title: model.label,
      details: `${model.providerLabel}\n${model.source}`,
    };
  }
  // Only `$name` and the message's own command: the spellings a skill's pill is keyed on.
  const name = /^\p{Sc}(.+)$/u.exec(url)?.[1];
  const skill =
    url === command?.source
      ? command.skill
      : name === undefined
        ? undefined
        : skills.find((entry) => entry.name === name);
  if (skill === undefined) return null;
  const path = skill.path && !/^[a-z][a-z\d+.-]*:\/\//i.test(skill.path) ? skill.path : undefined;
  return {
    kind: "skill",
    name: skill.name,
    title: formatProviderSkillDisplayName(skill),
    ...(path === undefined ? {} : { instructionsPath: path }),
  };
}

/**
 * A message's mentions for the native view's `linksJson`: first the pattern that makes them
 * links (`textLinkPattern`, an entry with no URL, which a renderer that cannot recognise text
 * skips), then each one's pill, as apps/mobile's useEnrichedLinkVariants draws them.
 */
export function mentionLinksJson(
  skills: ReadonlyArray<MentionSkill>,
  models: ReadonlyArray<MentionModel>,
  look: {
    /** A chip accent readable on the message; the message's text color for none. */
    readonly color: (accent: string | undefined) => string;
    readonly fontFamily: string;
  },
  command?: MentionSkillCommand & { readonly text: string },
): string {
  const pattern = mentionLinkPattern(skills, models, command);
  if (pattern === null) return "";
  const font = look.fontFamily === "" ? {} : { fontFamily: look.fontFamily };
  const entries: Array<MarkdownLinkEntry | { readonly textLinkPattern: string }> = [
    { textLinkPattern: pattern },
  ];
  if (command && skillCommandLinkPattern(command.text, command.source) !== null) {
    const color = look.color(SKILL_CHIP_ACCENT);
    // The text keeps `/name`, so selecting and copying the message gives the command back.
    entries.push({
      url: command.source,
      color,
      ...font,
      icon: SKILL_CHIP_ICON,
      iconTint: color,
      pill: markdownLinkPill(formatProviderSkillDisplayName(command.skill)),
    });
  }
  for (const skill of skills) {
    const color = look.color(SKILL_CHIP_ACCENT);
    entries.push({
      // Any currency sign opens a skill, as in apps/mobile, so the pill matches by pattern where
      // the renderer reads one; `url` is the usual spelling for a renderer that does not.
      pattern: `^\\p{Sc}${escapeRegExp(skill.name)}$`,
      url: `$${skill.name}`,
      color,
      ...font,
      icon: SKILL_CHIP_ICON,
      iconTint: color,
      pill: markdownLinkPill(formatProviderSkillDisplayName(skill)),
    });
  }
  for (const model of models) {
    const chip = Object.hasOwn(PROVIDER_CHIPS, model.driver) ? PROVIDER_CHIPS[model.driver] : null;
    const color = look.color(chip?.accent);
    entries.push({
      url: model.source,
      color,
      ...font,
      icon: chip ? `context-chip-icons/provider-${model.driver}.png` : MODEL_CHIP_ICON,
      // A logo with its own accent keeps its colors.
      ...(chip?.accent === undefined ? { iconTint: color } : {}),
      pill: markdownLinkPill(model.label),
    });
  }
  return JSON.stringify(entries);
}
