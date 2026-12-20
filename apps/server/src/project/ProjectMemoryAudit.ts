import {
  PROJECT_MEMORY_AUDIT_MAX_SUGGESTIONS,
  PROJECT_MEMORY_AUDIT_REASON_MAX_CHARS,
  PROJECT_MEMORY_COLD_DAYS,
  PROJECT_MEMORY_CONTENT_MAX_CHARS,
  PROJECT_MEMORY_TITLE_MAX_CHARS,
  type ProjectMemoryAuditSuggestion,
  type ProjectMemoryCategory,
  type ProjectMemoryEntry,
  type ProjectMemoryId,
} from "@t3tools/contracts";
import type { ProjectMemoryAuditRawSuggestion } from "@t3tools/provider-core/server/textGeneration";

const MS_PER_DAY = 86_400_000;
const MERGE_JACCARD_THRESHOLD = 0.6;
const MERGE_SUBSTRING_MIN_CHARS = 6;
const MERGE_SUBSTRING_MIN_RATIO = 0.65;

function clipText(value: string, maxChars: number): string {
  const normalized = value.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  if (maxChars <= 1) return normalized.slice(0, Math.max(0, maxChars));
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

function compactLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function memoryIdleDays(
  entry: Pick<ProjectMemoryEntry, "lastUsedAt" | "updatedAt">,
  nowMs: number,
): number {
  const refIso = entry.lastUsedAt ?? entry.updatedAt;
  const refMs = Date.parse(refIso);
  if (!Number.isFinite(refMs) || nowMs <= refMs) return 0;
  return Math.floor((nowMs - refMs) / MS_PER_DAY);
}

export function buildMemoryAuditPrompt(input: {
  readonly activeMemories: ReadonlyArray<ProjectMemoryEntry>;
  readonly nowIso: string;
  readonly nowMs: number;
}): string {
  const entries = input.activeMemories
    .map((entry) => {
      const idleDays = memoryIdleDays(entry, input.nowMs);
      const tier = entry.pinned ? "L0_PINNED" : "L1_ACTIVE";
      const lastUsed = entry.lastUsedAt ?? "never";
      const content = clipText(entry.content.replace(/\s+/g, " "), 500);
      return [
        `- id=${entry.id}`,
        `  tier=${tier} | category=${entry.category} | hits=${entry.hitCount} | lastUsed=${lastUsed} | updated=${entry.updatedAt} | idleDays=${idleDays}`,
        `  title: ${compactLine(entry.title)}`,
        `  content: ${content}`,
      ].join("\n");
    })
    .join("\n");

  return [
    "You audit a project's shared memory entries so the user can review and approve cleanups.",
    `Current UTC time: ${input.nowIso}`,
    "Guidelines:",
    "- Write reason, mergedTitle, and mergedContent in the dominant language of the memories (e.g. concise Chinese if memories are Chinese, otherwise English).",
    `- Prefer "archive" (safe, reversible) for obsolete, already-completed, one-off status notes, superseded rules, or cold non-L0 memories unused for >= ${PROJECT_MEMORY_COLD_DAYS} days.`,
    '- Propose "merge" when 2+ entries cover overlapping or duplicate topics: provide a concise consolidated mergedTitle, mergedContent, mergedCategory, and mergedPinned (true if any source is an L0 invariant).',
    '- Reserve "delete" ONLY for clearly broken, placeholder, or meaningless junk entries.',
    "- Never assign the same memory id to multiple suggestions.",
    "- Leave healthy, distinct, still-relevant memories untouched. Return an empty suggestions array if no cleanup is needed.",
    `- Return at most ${PROJECT_MEMORY_AUDIT_MAX_SUGGESTIONS} high-value suggestions.`,
    "",
    `Active memories (${input.activeMemories.length}):`,
    entries,
  ].join("\n");
}

export function sanitizeLlmMemoryAuditSuggestions(input: {
  readonly rawSuggestions: ReadonlyArray<ProjectMemoryAuditRawSuggestion>;
  readonly activeMemories: ReadonlyArray<ProjectMemoryEntry>;
}): ReadonlyArray<ProjectMemoryAuditSuggestion> {
  const activeById = new Map(input.activeMemories.map((entry) => [entry.id, entry]));
  const claimedIds = new Set<ProjectMemoryId>();
  const suggestions: Array<ProjectMemoryAuditSuggestion> = [];

  for (const raw of input.rawSuggestions) {
    if (suggestions.length >= PROJECT_MEMORY_AUDIT_MAX_SUGGESTIONS) break;
    const reason = clipText(compactLine(raw.reason), PROJECT_MEMORY_AUDIT_REASON_MAX_CHARS);
    if (reason.length === 0) continue;

    const validIds: Array<ProjectMemoryId> = [];
    const seenInItem = new Set<string>();
    for (const candidate of raw.memoryIds) {
      const trimmed = candidate.trim();
      if (trimmed.length === 0 || seenInItem.has(trimmed)) continue;
      seenInItem.add(trimmed);
      const entry = activeById.get(trimmed as ProjectMemoryId);
      if (entry === undefined || claimedIds.has(entry.id)) continue;
      validIds.push(entry.id);
    }

    if (raw.kind === "archive" || raw.kind === "delete") {
      const targetId = validIds[0];
      if (targetId === undefined) continue;
      claimedIds.add(targetId);
      suggestions.push({
        id: `audit_${suggestions.length + 1}`,
        kind: raw.kind,
        memoryId: targetId,
        reason,
      });
      continue;
    }

    if (validIds.length < 2) continue;
    const mergedTitle = clipText(compactLine(raw.mergedTitle), PROJECT_MEMORY_TITLE_MAX_CHARS);
    const mergedContent = clipText(raw.mergedContent, PROJECT_MEMORY_CONTENT_MAX_CHARS);
    if (mergedTitle.length === 0 || mergedContent.length === 0) continue;

    for (const id of validIds) {
      claimedIds.add(id);
    }
    const sources = validIds
      .map((id) => activeById.get(id))
      .filter((entry): entry is ProjectMemoryEntry => entry !== undefined);
    const mergedCategory: ProjectMemoryCategory = raw.mergedCategory;
    const mergedPinned = raw.mergedPinned || sources.some((entry) => entry.pinned);
    suggestions.push({
      id: `audit_${suggestions.length + 1}`,
      kind: "merge",
      sourceMemoryIds: validIds,
      mergedCategory,
      mergedTitle,
      mergedContent,
      mergedPinned,
      reason,
    });
  }

  return suggestions;
}

function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, " ")
    .trim();
}

function tokenizeTitle(title: string): Set<string> {
  const normalized = normalizeTitle(title);
  const tokens = new Set<string>();
  for (const match of normalized.matchAll(/[a-z0-9]{2,}/g)) {
    tokens.add(match[0]);
  }
  for (const match of normalized.matchAll(
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu,
  )) {
    const chunk = match[0];
    if (chunk.length === 1) {
      tokens.add(chunk);
      continue;
    }
    for (let index = 0; index < chunk.length - 1; index += 1) {
      tokens.add(chunk.slice(index, index + 2));
    }
  }
  return tokens;
}

function titlesLookSimilar(left: ProjectMemoryEntry, right: ProjectMemoryEntry): boolean {
  const leftNorm = normalizeTitle(left.title);
  const rightNorm = normalizeTitle(right.title);
  if (leftNorm.length === 0 || rightNorm.length === 0) return false;
  if (leftNorm === rightNorm) return true;
  if (left.category !== right.category) return false;

  const shorter = leftNorm.length <= rightNorm.length ? leftNorm : rightNorm;
  const longer = leftNorm.length <= rightNorm.length ? rightNorm : leftNorm;
  if (
    shorter.length >= MERGE_SUBSTRING_MIN_CHARS &&
    longer.includes(shorter) &&
    shorter.length / longer.length >= MERGE_SUBSTRING_MIN_RATIO
  ) {
    return true;
  }

  const leftTokens = tokenizeTitle(left.title);
  const rightTokens = tokenizeTitle(right.title);
  if (leftTokens.size === 0 || rightTokens.size === 0) return false;
  let intersection = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) intersection += 1;
  }
  const union = leftTokens.size + rightTokens.size - intersection;
  return union > 0 && intersection / union >= MERGE_JACCARD_THRESHOLD;
}

function mergeContentPreview(entries: ReadonlyArray<ProjectMemoryEntry>): string {
  const seen = new Set<string>();
  const segments: Array<string> = [];
  for (const entry of entries) {
    const trimmed = entry.content.trim();
    if (trimmed.length === 0) continue;
    const key = compactLine(trimmed).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    segments.push(trimmed);
  }
  return clipText(segments.join("\n\n"), PROJECT_MEMORY_CONTENT_MAX_CHARS);
}

/**
 * Deterministic fallback audit when no lightweight LLM is available or model generation fails.
 * Suggests merging duplicate/overlapping topics and safely archiving cold (>=30d unused, non-L0) entries.
 */
export function buildRuleBasedMemoryAuditSuggestions(input: {
  readonly activeMemories: ReadonlyArray<ProjectMemoryEntry>;
  readonly nowMs: number;
}): ReadonlyArray<ProjectMemoryAuditSuggestion> {
  const sorted = [...input.activeMemories].toSorted(
    (left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
  );
  const claimedIds = new Set<ProjectMemoryId>();
  const suggestions: Array<ProjectMemoryAuditSuggestion> = [];

  // 1. Cluster duplicate or near-duplicate titles into merge proposals.
  for (let i = 0; i < sorted.length; i += 1) {
    if (suggestions.length >= PROJECT_MEMORY_AUDIT_MAX_SUGGESTIONS) break;
    const seed = sorted[i]!;
    if (claimedIds.has(seed.id)) continue;
    const cluster: Array<ProjectMemoryEntry> = [seed];
    for (let j = i + 1; j < sorted.length; j += 1) {
      const candidate = sorted[j]!;
      if (claimedIds.has(candidate.id)) continue;
      if (cluster.some((member) => titlesLookSimilar(member, candidate))) {
        cluster.push(candidate);
      }
    }
    if (cluster.length < 2) continue;
    for (const member of cluster) {
      claimedIds.add(member.id);
    }
    const primary = cluster[0]!;
    const mergedContent = mergeContentPreview(cluster);
    if (mergedContent.length === 0) continue;
    suggestions.push({
      id: `audit_${suggestions.length + 1}`,
      kind: "merge",
      sourceMemoryIds: cluster.map((member) => member.id),
      mergedCategory: primary.category,
      mergedTitle: clipText(compactLine(primary.title), PROJECT_MEMORY_TITLE_MAX_CHARS),
      mergedContent,
      mergedPinned: cluster.some((member) => member.pinned),
      reason: clipText(
        `Detected ${cluster.length} overlapping entries with similar titles; consider consolidating into one concise memory.`,
        PROJECT_MEMORY_AUDIT_REASON_MAX_CHARS,
      ),
    });
  }

  // 2. Suggest safe archiving for cold non-L0 memories unused for >= 30 days.
  for (const entry of sorted) {
    if (suggestions.length >= PROJECT_MEMORY_AUDIT_MAX_SUGGESTIONS) break;
    if (claimedIds.has(entry.id) || entry.pinned) continue;
    const idleDays = memoryIdleDays(entry, input.nowMs);
    if (idleDays < PROJECT_MEMORY_COLD_DAYS) continue;
    claimedIds.add(entry.id);
    const usageDetail =
      entry.hitCount === 0
        ? "never read via L2"
        : `read ${entry.hitCount} ${entry.hitCount === 1 ? "time" : "times"}`;
    suggestions.push({
      id: `audit_${suggestions.length + 1}`,
      kind: "archive",
      memoryId: entry.id,
      reason: clipText(
        `Cold L1 memory: unused for ${idleDays} days (${usageDetail}). Safe to archive with 0 token cost.`,
        PROJECT_MEMORY_AUDIT_REASON_MAX_CHARS,
      ),
    });
  }

  return suggestions;
}
