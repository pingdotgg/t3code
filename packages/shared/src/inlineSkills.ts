import type { ServerProviderSkill } from "@t3tools/contracts";
import { LEADING_SLASH_SKILL_PATTERN, SKILL_MENTION_PATTERN } from "./composerInlineTokens.ts";

export type InlineSkill = Pick<ServerProviderSkill, "name" | "displayName">;

export interface MatchInlineSkillsOptions {
  /** Also match a leading `/skill` invocation at the start of `text` (user message opening). */
  readonly leadingSlash?: boolean;
}

export function formatProviderSkillDisplayName(
  skill: Pick<ServerProviderSkill, "name"> & { readonly displayName?: string | null | undefined },
): string {
  return skill.displayName?.trim() || skill.name;
}

function findInlineSkill<Skill extends InlineSkill>(
  skills: readonly Skill[],
  name: string,
  caseInsensitive: boolean,
): Skill | undefined {
  const exact = skills.find((candidate) => candidate.name === name);
  if (exact || !caseInsensitive) return exact;
  const lower = name.toLowerCase();
  return skills.find((candidate) => candidate.name.toLowerCase() === lower);
}

export function* matchInlineSkills<Skill extends InlineSkill>(
  text: string,
  skills: readonly Skill[],
  options?: MatchInlineSkillsOptions,
) {
  let slashEnd = 0;
  if (options?.leadingSlash) {
    const slashMatch = LEADING_SLASH_SKILL_PATTERN.exec(text);
    const name = slashMatch?.[2] ?? "";
    const skill = slashMatch && name ? findInlineSkill(skills, name, true) : undefined;
    if (slashMatch && skill) {
      const start = slashMatch[1]?.length ?? 0;
      const end = slashMatch[0].length;
      slashEnd = end;
      yield { start, end, skill, rawText: `/${name}` };
    }
  }
  const byName = new Map<string, Skill | undefined>();
  for (const match of text.matchAll(SKILL_MENTION_PATTERN)) {
    const name = match[2] ?? "";
    if (!byName.has(name)) {
      byName.set(name, findInlineSkill(skills, name, false));
    }
    const skill = byName.get(name);
    if (!skill) continue;
    const start = match.index + (match[1]?.length ?? 0);
    if (start < slashEnd) continue;
    yield { start, end: match.index + match[0].length, skill, rawText: `$${name}` };
  }
}
