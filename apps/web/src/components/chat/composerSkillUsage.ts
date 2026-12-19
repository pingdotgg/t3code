import { providerSkillSearchText } from "@t3tools/client-runtime/providerSkills";
import { matchInlineSkills, type InlineSkill } from "@t3tools/shared/inlineSkills";
import { useSyncExternalStore } from "react";

export interface ComposerSkillUsageEntry {
  readonly count: number;
  readonly lastUsedAt: number;
}

export type ComposerSkillUsageMap = Readonly<Record<string, ComposerSkillUsageEntry>>;

const STORAGE_KEY = "t3code:composer-skill-usage-v1";
const MAX_TRACKED_SKILLS = 200;
const EMPTY_USAGE: ComposerSkillUsageMap = {};

const listeners = new Set<() => void>();
let cachedSnapshot: ComposerSkillUsageMap | null = null;
let storageListening = false;
let storageWriteFailed = false;

function isValidUsageEntry(value: unknown): value is ComposerSkillUsageEntry {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.count === "number" &&
    Number.isFinite(candidate.count) &&
    candidate.count > 0 &&
    typeof candidate.lastUsedAt === "number" &&
    Number.isFinite(candidate.lastUsedAt)
  );
}

function readUsageFromStorage(): ComposerSkillUsageMap {
  if (typeof window === "undefined") return EMPTY_USAGE;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return EMPTY_USAGE;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return EMPTY_USAGE;
    }
    const result: Record<string, ComposerSkillUsageEntry> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const normalizedKey = providerSkillSearchText(key.trim());
      if (normalizedKey.length > 0 && isValidUsageEntry(value)) {
        result[normalizedKey] = {
          count: Math.floor(value.count),
          lastUsedAt: value.lastUsedAt,
        };
      }
    }
    return result;
  } catch {
    return EMPTY_USAGE;
  }
}

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  storageWriteFailed = false;
  cachedSnapshot = null;
  emitChange();
}

function writeUsageToStorage(next: ComposerSkillUsageMap): void {
  cachedSnapshot = next;
  if (typeof window !== "undefined") {
    try {
      if (Object.keys(next).length === 0) {
        window.localStorage.removeItem(STORAGE_KEY);
      } else {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      }
      storageWriteFailed = false;
    } catch {
      storageWriteFailed = true;
    }
  }
  emitChange();
}

function getComposerSkillUsageSnapshot(): ComposerSkillUsageMap {
  cachedSnapshot ??= readUsageFromStorage();
  return cachedSnapshot;
}

function subscribeComposerSkillUsage(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window !== "undefined" && !storageListening) {
    window.addEventListener("storage", handleStorageEvent);
    storageListening = true;
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && storageListening && typeof window !== "undefined") {
      if (!storageWriteFailed) {
        cachedSnapshot = null;
      }
      window.removeEventListener("storage", handleStorageEvent);
      storageListening = false;
    }
  };
}

export function useComposerSkillUsage(): ComposerSkillUsageMap {
  return useSyncExternalStore(
    subscribeComposerSkillUsage,
    getComposerSkillUsageSnapshot,
    () => EMPTY_USAGE,
  );
}

function recordComposerSkillUsage(skillNames: ReadonlyArray<string>, now = Date.now()): void {
  const uniqueKeys = new Set<string>();
  for (const name of skillNames) {
    const normalized = providerSkillSearchText(name.trim());
    if (normalized.length > 0) {
      uniqueKeys.add(normalized);
    }
  }
  if (uniqueKeys.size === 0) return;

  // Re-read storage before merging so increments in another window or pop-out are not overwritten,
  // while keeping in-memory counts when localStorage writes fail.
  const next: Record<string, ComposerSkillUsageEntry> = storageWriteFailed
    ? { ...readUsageFromStorage(), ...cachedSnapshot }
    : { ...readUsageFromStorage() };
  for (const key of uniqueKeys) {
    const existing = next[key];
    next[key] = {
      count: (existing?.count ?? 0) + 1,
      lastUsedAt: now,
    };
  }

  const entries = Object.entries(next);
  if (entries.length > MAX_TRACKED_SKILLS) {
    entries.sort(
      ([, left], [, right]) => right.count - left.count || right.lastUsedAt - left.lastUsedAt,
    );
    writeUsageToStorage(Object.fromEntries(entries.slice(0, MAX_TRACKED_SKILLS)));
    return;
  }

  writeUsageToStorage(next);
}

export function recordUsedSkillsFromPrompt(
  prompt: string,
  skills: ReadonlyArray<InlineSkill>,
  now = Date.now(),
): void {
  if (prompt.trim().length === 0 || skills.length === 0) return;
  const matched: string[] = [];
  for (const match of matchInlineSkills(prompt, skills)) {
    matched.push(match.skill.name);
  }
  if (matched.length > 0) {
    recordComposerSkillUsage(matched, now);
  }
}

export function clearComposerSkillUsage(): void {
  writeUsageToStorage(EMPTY_USAGE);
}
