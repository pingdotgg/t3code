/**
 * Cross-client `@handle` mention rules (inspired by Block Buzz v4 spec).
 * Shared across web, desktop, and mobile with literal JSON fixtures so every
 * client produces the exact same candidates, ordering, and send-blocking rules.
 */

export interface MentionCandidate {
  readonly id: string;
  readonly handle: string;
  readonly name: string;
  readonly previousHandles?: readonly string[];
  readonly recentRank?: number;
}

export type MentionMatchTier = 0 | 1 | 2 | 3;

export interface MentionMatch {
  readonly candidate: MentionCandidate;
  readonly tier: MentionMatchTier;
  readonly matchedField: "handle" | "previousHandle" | "name";
}

export interface PendingMention {
  readonly rawText: string;
  readonly resolvedId: string | null;
}

/** NFKD normalize, strip combining marks, and lowercase. */
function normalizeMentionQuery(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .trim()
    .toLowerCase();
}

function splitWords(normalized: string): readonly string[] {
  return normalized.split(/[\s._-]+/).filter((word) => word.length > 0);
}

function matchTierForField(query: string, fieldValue: string): MentionMatchTier | null {
  const value = normalizeMentionQuery(fieldValue);
  if (value.length === 0) return null;
  if (query.length === 0) return 3;
  // Tier 0: exact match
  if (value === query) return 0;
  // Tier 1: prefix match
  if (value.startsWith(query)) return 1;
  // Tier 2 / 3: word-exact or word-prefix (never infix!)
  const words = splitWords(value);
  for (const word of words) {
    if (word === query) return 2;
  }
  for (const word of words) {
    if (word.startsWith(query)) return 3;
  }
  return null;
}

/**
 * Match and sort mention candidates: tier (exact < prefix < word-exact < word-prefix, never infix),
 * then field priority (handle < previousHandle < name), recency, and lexicographic handle.
 */
export function matchMentionCandidates(
  rawQuery: string,
  candidates: readonly MentionCandidate[],
): readonly MentionMatch[] {
  const query = normalizeMentionQuery(rawQuery.replace(/^@+/, ""));
  const fieldPriority: Record<MentionMatch["matchedField"], number> = {
    handle: 0,
    previousHandle: 1,
    name: 2,
  };

  const matches: MentionMatch[] = [];
  for (const candidate of candidates) {
    const checks: Array<{ field: MentionMatch["matchedField"]; tier: MentionMatchTier | null }> = [
      { field: "handle", tier: matchTierForField(query, candidate.handle) },
      ...(candidate.previousHandles ?? []).map((prev) => ({
        field: "previousHandle" as const,
        tier: matchTierForField(query, prev),
      })),
      { field: "name", tier: matchTierForField(query, candidate.name) },
    ];
    let best: MentionMatch | null = null;
    for (const check of checks) {
      if (check.tier === null) continue;
      if (
        best === null ||
        check.tier < best.tier ||
        (check.tier === best.tier && fieldPriority[check.field] < fieldPriority[best.matchedField])
      ) {
        best = { candidate, tier: check.tier, matchedField: check.field };
      }
    }
    if (best !== null) {
      matches.push(best);
    }
  }

  matches.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (fieldPriority[a.matchedField] !== fieldPriority[b.matchedField]) {
      return fieldPriority[a.matchedField] - fieldPriority[b.matchedField];
    }
    const recA = a.candidate.recentRank ?? Number.MAX_SAFE_INTEGER;
    const recB = b.candidate.recentRank ?? Number.MAX_SAFE_INTEGER;
    if (recA !== recB) return recA - recB;
    return a.candidate.handle.localeCompare(b.candidate.handle);
  });

  return matches;
}

/**
 * Space/punctuation auto-select fires ONLY for an exact, unique match that no
 * longer candidate handle extends.
 */
export function resolveUniqueAutoSelect(
  rawQuery: string,
  candidates: readonly MentionCandidate[],
): MentionCandidate | null {
  const query = normalizeMentionQuery(rawQuery.replace(/^@+/, ""));
  if (query.length === 0) return null;
  const matches = matchMentionCandidates(query, candidates);
  const exact = matches.filter((m) => m.tier === 0);
  if (exact.length !== 1) return null;
  const target = exact[0]!.candidate;
  const hasLongerPrefixExtension = candidates.some((other) => {
    if (other.id === target.id) return false;
    const normHandle = normalizeMentionQuery(other.handle);
    if (normHandle.startsWith(query) && normHandle.length > query.length) return true;
    return (other.previousHandles ?? []).some((prev) => {
      const normPrev = normalizeMentionQuery(prev);
      return normPrev.startsWith(query) && normPrev.length > query.length;
    });
  });
  return hasLongerPrefixExtension ? null : target;
}

/** Blocks sending while any pending mention chip remains unresolved. */
export function canSendWithPendingMentions(pending: readonly PendingMention[]): boolean {
  return pending.every((item) => item.resolvedId !== null);
}
