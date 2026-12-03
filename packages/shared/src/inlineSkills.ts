import type { ServerProviderSkill } from "@t3tools/contracts";

export type InlineSkill = Pick<ServerProviderSkill, "name" | "displayName">;

export function formatProviderSkillDisplayName(
  skill: Pick<ServerProviderSkill, "name"> & { readonly displayName?: string | null | undefined },
): string {
  return skill.displayName?.trim() || skill.name;
}

const SKILL_MONEY_GUARD_PATTERN = String.raw`[0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?`;
const SKILL_NAME_PATTERN = String.raw`(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9:_-]*)`;

const SKILL_TOKEN_REGEX = new RegExp(
  String.raw`(^|\s)\p{Sc}(?!${SKILL_MONEY_GUARD_PATTERN}(?:\s|$))${SKILL_NAME_PATTERN}(?=\s|$)`,
  "gu",
);

const SKILL_NAME_EXACT_REGEX = new RegExp(
  String.raw`^(?!${SKILL_MONEY_GUARD_PATTERN}$)${SKILL_NAME_PATTERN}$`,
  "u",
);

const EXACT_SKILL_TOKEN_REGEX = new RegExp(
  String.raw`^\p{Sc}(?!${SKILL_MONEY_GUARD_PATTERN}$)${SKILL_NAME_PATTERN}$`,
  "u",
);

export function isInlineSkillName(name: string): boolean {
  return SKILL_NAME_EXACT_REGEX.test(name);
}

export function matchInlineCodeSkill<Skill extends Pick<InlineSkill, "name">>(
  codeText: string,
  skills: readonly Skill[],
): Skill | undefined {
  if (skills.length === 0) return undefined;
  const trimmed = codeText.trim();
  const match = EXACT_SKILL_TOKEN_REGEX.exec(trimmed);
  if (!match) return undefined;
  const name = match[1]!;
  return skills.find((candidate) => candidate.name === name);
}

export function* matchInlineSkills<Skill extends InlineSkill>(
  text: string,
  skills: readonly Skill[],
) {
  const byName = new Map<string, Skill | undefined>();
  for (const match of text.matchAll(SKILL_TOKEN_REGEX)) {
    const name = match[2] ?? "";
    if (!byName.has(name)) {
      byName.set(
        name,
        skills.find((candidate) => candidate.name === name),
      );
    }
    const skill = byName.get(name);
    if (!skill) continue;
    const start = match.index + (match[1]?.length ?? 0);
    yield { start, end: match.index + match[0].length, skill, rawText: `$${name}` };
  }
}
