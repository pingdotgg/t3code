import {
  collectComposerModelMentions,
  composerModelMentionCandidates,
} from "@t3tools/client-runtime/composer-model-mentions";
import {
  providerSkillHasFile,
  resolveProviderMentionSkillsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveOfficialAcpRegistryIconUrl } from "@t3tools/contracts/acpRegistry";
import { type ServerConfig, type ServerProvider } from "@t3tools/contracts/server";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { formatProviderSkillDisplayName, matchInlineSkills } from "@t3tools/shared/inlineSkills";
import * as Schema from "effect/Schema";
import * as Html from "effect/ui/html/Html";

import { providerLogoColor } from "../../components/composer/providerIcons.ts";
import type { RetainedSkillMentions } from "../../queries/LiveSkillMentions.ts";

const linearizeSrgb = (channel: number) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;

const formatNumber = (value: number, digits: number) => Number(value.toFixed(digits)).toString();

// Pure hex-to-OKLCH avoids pulling culori into boot via contextChips.ts.
function modelChipAccentWithHueOf(hex: string): string | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  const raw = match[1]!;
  const full = raw.length === 3 ? `${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}` : raw;
  const r = linearizeSrgb(Number.parseInt(full.slice(0, 2), 16) / 255);
  const g = linearizeSrgb(Number.parseInt(full.slice(2, 4), 16) / 255);
  const b = linearizeSrgb(Number.parseInt(full.slice(4, 6), 16) / 255);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bLab = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(a, bLab);
  const h = C < 1e-7 ? 0 : ((((Math.atan2(bLab, a) * 180) / Math.PI) % 360) + 360) % 360;
  return `oklch(from var(--context-chip-model) l ${formatNumber(C, 4)} ${formatNumber(h, 2)})`;
}

// apps/web SkillInlineText and ModelMentionChip: `$skill` and `model:<instance>/<model>` in a
// message's paragraphs, list items and table cells draw as chips, outside code and links.

/** A model a `model:` mention names, as apps/web's ModelMentionChip presents it. */
export const MarkdownModelMention = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  label: Schema.String,
  providerLabel: Schema.String,
  driver: Schema.String,
  providerDisplayName: Schema.String,
  /** An ACP registry agent's own icon. */
  iconUrl: Schema.String,
  /** The chip's accent in the provider logo's hue; empty for marks without one. */
  accent: Schema.String,
});
export type MarkdownModelMention = typeof MarkdownModelMention.Type;

/** A skill of the thread's provider, as apps/web's SkillChipPopover presents it. */
export const MarkdownSkillMention = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  description: Schema.NullOr(Schema.String),
  path: Schema.String,
});
export type MarkdownSkillMention = typeof MarkdownSkillMention.Type;

export const MarkdownMentions = Schema.Struct({
  models: Schema.Array(MarkdownModelMention),
  skills: Schema.Array(MarkdownSkillMention),
});
export type MarkdownMentions = typeof MarkdownMentions.Type;

const NO_MENTIONS: MarkdownMentions = { models: [], skills: [] };

/** apps/web getDisplayModelName: "GPT 6.0 Astra" under sub-provider "GPT" shows "6.0 Astra". */
function displayModelName(model: ServerProvider["models"][number]): string {
  const qualifier = model.subProvider?.trim();
  if (!qualifier) return model.name;
  const escaped = qualifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escaped}(?:\\s*[.:/-]\\s*|\\s+)`, "iu");
  return model.name.replace(pattern, "").trim() || model.name;
}

const modelMentionsOf = (providers: ReadonlyArray<ServerProvider>) =>
  providers.flatMap((provider) => {
    const providerDisplayName = resolveProviderInstanceDisplayName(provider);
    const color = providerLogoColor(provider.driver);
    const accent = (color && modelChipAccentWithHueOf(color)) || "";
    const iconUrl =
      provider.driver === "acpRegistry"
        ? (resolveOfficialAcpRegistryIconUrl(provider.iconUrl) ?? "")
        : "";
    return provider.models.map((option): MarkdownModelMention => ({
      instanceId: provider.instanceId,
      model: option.slug,
      label: displayModelName(option),
      providerLabel: option.subProvider ?? providerDisplayName,
      driver: provider.driver,
      providerDisplayName,
      iconUrl,
      accent,
    }));
  });

const catalogs = new WeakMap<ServerConfig, Map<string, MarkdownMentions>>();
// Status pushes replace the config without changing its models or skills; each scope's last
// catalog keeps its identity then, so no message draws again.
const lastCatalogs = new Map<
  string,
  { readonly json: string; readonly mentions: MarkdownMentions }
>();

/**
 * What markdown can chip: every model of the environment's providers, and with a `provider`, its
 * skills for the checkout (apps/web ChatView's timelineSkills). Without one, models alone, as
 * apps/web's markdown outside the timeline draws them.
 */
export function markdownMentionsOf(
  config: ServerConfig | null,
  provider: ProviderInstanceId | undefined,
  cwd: string,
  retained: RetainedSkillMentions = [],
): MarkdownMentions {
  if (config === null) return NO_MENTIONS;
  const held = retained.find((entry) => entry.instanceId === provider);
  const key = `${provider ?? ""}\u0000${cwd}\u0000${held?.checkedAt ?? ""}`;
  const byKey = catalogs.get(config) ?? new Map<string, MarkdownMentions>();
  catalogs.set(config, byKey);
  const cached = byKey.get(key);
  if (cached !== undefined) return cached;
  const active = config.providers.find((candidate) => candidate.instanceId === provider);
  const mentions: MarkdownMentions = {
    models: modelMentionsOf(config.providers),
    skills: (active === undefined
      ? []
      : resolveProviderMentionSkillsForCwd(active, cwd, held === undefined ? [] : [held])
    ).map((skill) => ({
      name: skill.name,
      label: formatProviderSkillDisplayName(skill),
      description: skill.description?.trim() || skill.shortDescription?.trim() || null,
      // A kept name has no file until its folder is scanned; "" opens nothing.
      path: skill.path ?? "",
    })),
  };
  const json = JSON.stringify(mentions);
  const last = lastCatalogs.get(key);
  const stable = last?.json === json ? last.mentions : mentions;
  lastCatalogs.set(key, { json, mentions: stable });
  byKey.set(key, stable);
  return stable;
}

/** A thread's mention catalog, which every chat markdown under it reads. */
export const MarkdownMentionCatalog = Html.component({
  name: "MarkdownMentionCatalog",
  props: Schema.Struct({ mentions: MarkdownMentions }),
  model: Schema.Null,
  message: Schema.Never,
  shares: {
    value: ({ props }) => props.mentions,
    schema: MarkdownMentions,
  },
}).make({
  init: () => null,
  update: ($) => $.model,
});

export type MentionSegment =
  | string
  | { readonly kind: "skill"; readonly skill: MarkdownSkillMention; readonly source: string }
  | { readonly kind: "model"; readonly model: MarkdownModelMention; readonly source: string };

/**
 * apps/web SkillInlineText: `text` split into its words and chips. A model mention the catalog
 * doesn't know stays its source text.
 */
export function mentionSegments(
  text: string,
  mentions: MarkdownMentions,
): ReadonlyArray<MentionSegment> {
  const chips: Array<{ start: number; end: number; segment: MentionSegment }> = [];
  if (mentions.skills.length > 0) {
    for (const { start, end, skill, rawText } of matchInlineSkills(text, mentions.skills)) {
      chips.push({ start, end, segment: { kind: "skill", skill, source: rawText } });
    }
  }
  for (const mention of collectComposerModelMentions(text)) {
    // A closing curly quote or `’s` after a known model stays text after its chip.
    const known = composerModelMentionCandidates(mention).flatMap((candidate) => {
      const model = mentions.models.find(
        (entry) => entry.instanceId === candidate.instanceId && entry.model === candidate.model,
      );
      return model === undefined ? [] : [{ candidate, model }];
    })[0];
    chips.push(
      known === undefined
        ? { start: mention.start, end: mention.end, segment: mention.source }
        : {
            start: mention.start,
            end: known.candidate.end,
            segment: { kind: "model", model: known.model, source: known.candidate.source },
          },
    );
  }
  if (chips.length === 0) return [text];
  const segments: Array<MentionSegment> = [];
  let cursor = 0;
  for (const chip of [...chips].sort((left, right) => left.start - right.start)) {
    if (chip.start < cursor) continue;
    if (chip.start > cursor) segments.push(text.slice(cursor, chip.start));
    segments.push(chip.segment);
    cursor = chip.end;
  }
  if (cursor < text.length) segments.push(text.slice(cursor));
  return segments;
}

const hasChip = (segments: ReadonlyArray<MentionSegment>) =>
  segments.some((segment) => typeof segment !== "string");

// Loose on purpose: in `**$skill**` the source has no word boundary, but the bold text does.
const SKILL_CANDIDATE = /\p{Sc}([a-zA-Z0-9][a-zA-Z0-9:_-]*)/gu;

/**
 * The catalog entries `markdown` may mention, so a message draws again only when one of its own
 * chips changes; `undefined` when it names none.
 */
export function mentionsInMarkdown(
  markdown: string,
  catalog: MarkdownMentions | undefined,
): MarkdownMentions | undefined {
  if (catalog === undefined) return undefined;
  const models = markdown.includes("model:")
    ? catalog.models.filter((entry) =>
        markdown.includes(`model:${entry.instanceId}/${entry.model}`),
      )
    : [];
  const names =
    catalog.skills.length === 0
      ? new Set<string>()
      : new Set(Array.from(markdown.matchAll(SKILL_CANDIDATE), (match) => match[1] ?? ""));
  const skills = catalog.skills.filter((skill) => names.has(skill.name));
  return models.length === 0 && skills.length === 0 ? undefined : { models, skills };
}

export const MARKDOWN_MENTION_TAG = "t3-markdown-mention";

// apps/web renders chips in p, li, th and td, and never in code or links.
const MENTION_HOSTS = "p, li, th, td";
const MENTION_SKIPPED = `code, pre, a, button, [data-slot='context-chip'], ${MARKDOWN_MENTION_TAG}`;

function mentionElement(
  segment: Exclude<MentionSegment, string>,
  options: { readonly locale: string; readonly canOpen: boolean },
): HTMLElement {
  const element = document.createElement(MARKDOWN_MENTION_TAG);
  const label = segment.kind === "model" ? segment.model.label : segment.skill.label;
  const attributes: Record<string, string> = {
    kind: segment.kind,
    label,
    source: segment.source,
    locale: options.locale,
    ...(segment.kind === "model"
      ? {
          "provider-label": segment.model.providerLabel,
          driver: segment.model.driver,
          "provider-display-name": segment.model.providerDisplayName,
          "icon-url": segment.model.iconUrl,
          accent: segment.model.accent,
        }
      : {
          description: segment.skill.description ?? "",
          path: segment.skill.path,
          // A provider's virtual skill (a URI, not a file) has no instructions to open.
          "can-open":
            options.canOpen && segment.skill.path !== "" && providerSkillHasFile(segment.skill)
              ? "true"
              : "false",
        }),
  };
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.dataset.markdownCopy = segment.source;
  // The label until the element mounts its chip, so the text never shows its source.
  element.textContent = label;
  return element;
}

/** Each mention in `node`'s paragraphs, list items and table cells becomes its chip. */
export function drawMentionChips(
  node: ParentNode,
  mentions: MarkdownMentions | undefined,
  options: { readonly locale: string; readonly canOpen: boolean },
) {
  if (mentions === undefined) return;
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const texts: Array<Text> = [];
  for (let next = walker.nextNode(); next !== null; next = walker.nextNode()) {
    const parent = next.parentElement;
    if (!(next instanceof Text) || parent === null) continue;
    if (parent.closest(MENTION_SKIPPED) !== null || parent.closest(MENTION_HOSTS) === null) {
      continue;
    }
    texts.push(next);
  }
  for (const text of texts) {
    const segments = mentionSegments(text.data, mentions);
    if (!hasChip(segments)) continue;
    text.replaceWith(
      ...segments.map((segment) =>
        typeof segment === "string" ? segment : mentionElement(segment, options),
      ),
    );
  }
}

/**
 * apps/web's minimap preview: where `node` would draw a known model as a chip, the text reads the
 * model's slug. In a `cut` text, the last block and text after a `[` in its block keep the
 * mention as written, since the text past the cut can still change them.
 */
export function modelMentionsAsSlugs(
  node: ParentNode,
  models: ReadonlyArray<MarkdownModelMention>,
  cut: boolean,
) {
  if (models.length === 0) return;
  const unfinished = cut
    ? [...node.children].findLast((child) => !child.hasAttribute("data-footnotes"))
    : undefined;
  const mentions: MarkdownMentions = { models, skills: [] };
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const bracketed = new Set<Element>();
  const texts: Array<{ text: Text; bracketed: boolean }> = [];
  for (let next = walker.nextNode(); next !== null; next = walker.nextNode()) {
    const parent = next.parentElement;
    const host = parent?.closest(MENTION_HOSTS);
    if (!(next instanceof Text) || parent === null || host == null) continue;
    if (parent.closest(MENTION_SKIPPED) !== null || unfinished?.contains(next)) continue;
    texts.push({ text: next, bracketed: bracketed.has(host) });
    if (cut && next.data.includes("[")) bracketed.add(host);
  }
  for (const { text, bracketed: before } of texts) {
    if (before) continue;
    const value = text.data;
    let read = 0;
    text.data = mentionSegments(value, mentions)
      .map((segment) => {
        const start = read;
        const source = typeof segment === "string" ? segment : segment.source;
        read += source.length;
        return typeof segment === "string" ||
          segment.kind !== "model" ||
          (cut && value.lastIndexOf("[", start) !== -1)
          ? source
          : segment.model.model;
      })
      .join("");
  }
}
