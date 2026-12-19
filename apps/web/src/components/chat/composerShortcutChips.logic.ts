import {
  dedupeProviderSkillsByName,
  isProviderSkillUserInvocable,
  providerSkillSearchText,
} from "@t3tools/client-runtime/providerSkills";
import {
  MAX_COMPOSER_SHORTCUT_LIMIT,
  MIN_COMPOSER_SHORTCUT_LIMIT,
  type ComposerShortcutAction,
  type ComposerShortcutDisplay,
  type ComposerShortcutEntry,
  type ComposerShortcutScope,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";

import type { ComposerSkillUsageMap } from "./composerSkillUsage";

export interface ResolvedComposerShortcutChip {
  readonly id: string;
  readonly kind: "skill" | "prompt";
  readonly label: string;
  readonly promptText: string;
  readonly insertText: string;
  readonly description: string | null;
  readonly skillName: string | null;
  readonly action: ComposerShortcutAction;
  readonly pinned: boolean;
}

export interface ResolveComposerShortcutChipsInput {
  readonly display: ComposerShortcutDisplay;
  readonly defaultAction: ComposerShortcutAction;
  readonly limit: number;
  readonly pinned: ReadonlyArray<ComposerShortcutEntry>;
  readonly availableSkills: ReadonlyArray<ServerProviderSkill>;
  readonly usage: ComposerSkillUsageMap;
  readonly isNewThread: boolean;
}

function normalizeSkillKey(name: string): string {
  return providerSkillSearchText(name.trim());
}

function matchesThreadScope(
  scope: ComposerShortcutScope | undefined,
  isNewThread: boolean,
): boolean {
  if (scope === undefined || scope === "always") return true;
  return scope === "new-thread" ? isNewThread : !isNewThread;
}

function skillDescription(skill: ServerProviderSkill): string | null {
  return skill.shortDescription?.trim() || skill.description?.trim() || null;
}

function clampComposerShortcutLimit(limit: number): number {
  if (!Number.isFinite(limit)) return MIN_COMPOSER_SHORTCUT_LIMIT;
  return Math.max(
    MIN_COMPOSER_SHORTCUT_LIMIT,
    Math.min(MAX_COMPOSER_SHORTCUT_LIMIT, Math.floor(limit)),
  );
}

export function resolveComposerShortcutChips(
  input: ResolveComposerShortcutChipsInput,
): ResolvedComposerShortcutChip[] {
  if (input.display === "off") return [];
  if (input.display === "new-thread" && !input.isNewThread) return [];

  const limit = clampComposerShortcutLimit(input.limit);
  const invocableSkills = dedupeProviderSkillsByName(
    input.availableSkills.filter(isProviderSkillUserInvocable),
  );
  const skillsByKey = new Map<string, ServerProviderSkill>();
  for (const skill of invocableSkills) {
    skillsByKey.set(normalizeSkillKey(skill.name), skill);
  }

  const resolved: ResolvedComposerShortcutChip[] = [];
  const pinnedSkillKeys = new Set<string>();
  for (const entry of input.pinned) {
    if (entry.kind === "skill") {
      pinnedSkillKeys.add(normalizeSkillKey(entry.value));
    }
  }
  const usedSkillKeys = new Set<string>();

  for (const entry of input.pinned) {
    if (resolved.length >= limit) break;
    if (!matchesThreadScope(entry.scope, input.isNewThread)) continue;

    const action = entry.action ?? input.defaultAction;
    if (entry.kind === "skill") {
      const key = normalizeSkillKey(entry.value);
      const skill = skillsByKey.get(key);
      if (!skill || usedSkillKeys.has(key)) continue;
      usedSkillKeys.add(key);
      resolved.push({
        id: entry.id,
        kind: "skill",
        label: entry.label.trim() || formatProviderSkillDisplayName(skill),
        promptText: `$${skill.name}`,
        insertText: `$${skill.name} `,
        description: skillDescription(skill),
        skillName: skill.name,
        action,
        pinned: true,
      });
      continue;
    }

    const promptText = entry.value.trim();
    if (promptText.length === 0) continue;
    resolved.push({
      id: entry.id,
      kind: "prompt",
      label: entry.label.trim(),
      promptText,
      insertText: `${promptText} `,
      description: promptText,
      skillName: null,
      action,
      pinned: true,
    });
  }

  if (resolved.length >= limit) {
    return resolved;
  }

  const remainingSkills = invocableSkills
    .filter((skill) => !pinnedSkillKeys.has(normalizeSkillKey(skill.name)))
    .toSorted((left, right) => {
      const leftUsage = input.usage[normalizeSkillKey(left.name)];
      const rightUsage = input.usage[normalizeSkillKey(right.name)];
      const countDiff = (rightUsage?.count ?? 0) - (leftUsage?.count ?? 0);
      if (countDiff !== 0) return countDiff;
      const recencyDiff = (rightUsage?.lastUsedAt ?? 0) - (leftUsage?.lastUsedAt ?? 0);
      if (recencyDiff !== 0) return recencyDiff;
      return left.name.localeCompare(right.name);
    });

  for (const skill of remainingSkills) {
    if (resolved.length >= limit) break;
    const key = normalizeSkillKey(skill.name);
    const hasUsage = (input.usage[key]?.count ?? 0) > 0;
    resolved.push({
      id: `auto-skill:${key}`,
      kind: "skill",
      label: formatProviderSkillDisplayName(skill),
      promptText: `$${skill.name}`,
      insertText: `$${skill.name} `,
      description: skillDescription(skill),
      skillName: skill.name,
      // Cold-start skills with zero usage insert instead of auto-sending so unfamiliar skills never fire on one click.
      action: hasUsage ? input.defaultAction : "insert",
      pinned: false,
    });
  }

  return resolved;
}

export function sameComposerShortcuts(
  left: ReadonlyArray<ComposerShortcutEntry>,
  right: ReadonlyArray<ComposerShortcutEntry>,
): boolean {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      entry.id === other.id &&
      entry.kind === other.kind &&
      entry.label === other.label &&
      entry.value === other.value &&
      entry.action === other.action &&
      entry.scope === other.scope
    );
  });
}
