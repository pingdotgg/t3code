import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

export type IncomingShareTarget =
  | {
      readonly kind: "thread";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    }
  | {
      readonly kind: "project";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    };

export interface ShareTargetDonation {
  readonly id: string;
  readonly target: IncomingShareTarget;
  readonly title: string;
  readonly subtitle: string;
  readonly kind: IncomingShareTarget["kind"];
  readonly monogram: string;
  readonly avatarSeed: string;
}

export type IncomingShareRouteDecision =
  | { readonly kind: "wait-for-catalog" }
  | {
      readonly kind: "thread";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    }
  | {
      readonly kind: "project-new-chat";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    }
  | {
      readonly kind: "prompt-active-thread-or-new-chat";
      readonly activeThreadRef: ScopedThreadRef;
    }
  | {
      readonly kind: "new-chat";
      readonly reason: "untargeted" | "missing-thread" | "missing-project";
    };

const CANONICAL_PREFIX = "t3:";
const LEGACY_THREAD_SHORTCUT_PREFIX = "thread:/threads/";
const LEGACY_PROJECT_SHORTCUT_PREFIX = "project:/projects/";

function decodeSegment(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

/** Encodes a share target into a stable, URL-safe native identifier (`t3:<kind>:<env>:<id>`). */
export function encodeIncomingShareTargetId(target: IncomingShareTarget): string {
  const env = encodeURIComponent(target.environmentId);
  switch (target.kind) {
    case "thread":
      return `${CANONICAL_PREFIX}thread:${env}:${encodeURIComponent(target.threadId)}`;
    case "project":
      return `${CANONICAL_PREFIX}project:${env}:${encodeURIComponent(target.projectId)}`;
  }
}

/**
 * Decodes a native share target identifier from iOS `INSendMessageIntent.conversationIdentifier`,
 * the Share Extension picker, or Android `EXTRA_SHORTCUT_ID` (including launcher thread shortcut IDs).
 */
export function parseIncomingShareTargetId(
  raw: string | null | undefined,
): IncomingShareTarget | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith(CANONICAL_PREFIX)) {
    const parts = trimmed.slice(CANONICAL_PREFIX.length).split(":");
    if (parts.length !== 3) return null;
    const [kind, rawEnv, rawId] = parts;
    const environmentId = decodeSegment(rawEnv);
    const recordId = decodeSegment(rawId);
    if (environmentId === null || recordId === null) return null;
    if (kind === "thread") {
      return {
        kind: "thread",
        environmentId: EnvironmentId.make(environmentId),
        threadId: ThreadId.make(recordId),
      };
    }
    if (kind === "project") {
      return {
        kind: "project",
        environmentId: EnvironmentId.make(environmentId),
        projectId: ProjectId.make(recordId),
      };
    }
    return null;
  }

  if (trimmed.startsWith(LEGACY_THREAD_SHORTCUT_PREFIX)) {
    const rest = trimmed.slice(LEGACY_THREAD_SHORTCUT_PREFIX.length);
    if (rest.includes("?") || rest.includes("#")) return null;
    const parts = rest.split("/");
    if (parts.length !== 2) return null;
    const environmentId = decodeSegment(parts[0]);
    const threadId = decodeSegment(parts[1]);
    if (environmentId === null || threadId === null) return null;
    return {
      kind: "thread",
      environmentId: EnvironmentId.make(environmentId),
      threadId: ThreadId.make(threadId),
    };
  }

  if (trimmed.startsWith(LEGACY_PROJECT_SHORTCUT_PREFIX)) {
    const rest = trimmed.slice(LEGACY_PROJECT_SHORTCUT_PREFIX.length);
    if (rest.includes("?") || rest.includes("#")) return null;
    const parts = rest.split("/");
    if (parts.length !== 2) return null;
    const environmentId = decodeSegment(parts[0]);
    const projectId = decodeSegment(parts[1]);
    if (environmentId === null || projectId === null) return null;
    return {
      kind: "project",
      environmentId: EnvironmentId.make(environmentId),
      projectId: ProjectId.make(projectId),
    };
  }

  return null;
}

/** Derives a 1–2 character locale-independent monogram for native share-sheet avatars. */
export function shareTargetMonogram(title: string, fallback = "T3"): string {
  const words = title
    .trim()
    .split(/[\s\-_/.:]+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+/u, ""))
    .filter((word) => word.length > 0);
  if (words.length === 0) return fallback.toUpperCase().slice(0, 2) || "T3";
  if (words.length >= 2) {
    const first = [...words[0]!][0] ?? "";
    const second = [...words[1]!][0] ?? "";
    const combined = `${first}${second}`.toUpperCase();
    return combined || fallback.toUpperCase().slice(0, 2);
  }
  const chars = [...words[0]!].filter((char) => /[\p{L}\p{N}]/u.test(char));
  const combined = chars.slice(0, 2).join("").toUpperCase();
  return combined || fallback.toUpperCase().slice(0, 2);
}

function joinSubtitle(parts: ReadonlyArray<string | undefined>): string {
  return parts
    .map((part) => part?.trim() ?? "")
    .filter((part) => part.length > 0)
    .join(" · ");
}

export function buildThreadShareTargetDonation(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectTitle?: string;
  readonly environmentLabel?: string;
  readonly fallbackTitle?: string;
}): ShareTargetDonation {
  const target: IncomingShareTarget = {
    kind: "thread",
    environmentId: input.environmentId,
    threadId: input.threadId,
  };
  const title = input.title.trim() || input.fallbackTitle?.trim() || "Thread";
  return {
    id: encodeIncomingShareTargetId(target),
    target,
    title,
    subtitle: joinSubtitle([input.projectTitle, input.environmentLabel]),
    kind: "thread",
    monogram: shareTargetMonogram(title, "T3"),
    avatarSeed: `${input.environmentId}:${input.threadId}`,
  };
}

export function buildProjectShareTargetDonation(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly environmentLabel?: string;
  readonly fallbackTitle?: string;
}): ShareTargetDonation {
  const target: IncomingShareTarget = {
    kind: "project",
    environmentId: input.environmentId,
    projectId: input.projectId,
  };
  const title = input.title.trim() || input.fallbackTitle?.trim() || "Project";
  return {
    id: encodeIncomingShareTargetId(target),
    target,
    title,
    subtitle: joinSubtitle([input.environmentLabel]),
    kind: "project",
    monogram: shareTargetMonogram(title, "P"),
    avatarSeed: `${input.environmentId}:${input.projectId}`,
  };
}

export interface ShareTargetDonationTrackerOptions {
  /** Minimum time between identical donations for the same target (default: 60s). */
  readonly minIntervalMs?: number;
  /** Maximum tracked target IDs kept in memory for rename/deletion reconciliation. */
  readonly maxTracked?: number;
}

interface TrackedDonation {
  readonly title: string;
  readonly subtitle: string;
  readonly donatedAtMs: number;
}

/**
 * Throttles and deduplicates share-sheet donations, and computes deletions/updates when tracked
 * threads or projects are renamed or removed.
 */
export function createShareTargetDonationTracker(options?: ShareTargetDonationTrackerOptions) {
  const minIntervalMs = options?.minIntervalMs ?? 60_000;
  const maxTracked = options?.maxTracked ?? 64;
  const tracked = new Map<string, TrackedDonation>();

  const trimOldest = () => {
    while (tracked.size > maxTracked) {
      const oldestKey = tracked.keys().next().value;
      if (oldestKey === undefined) break;
      tracked.delete(oldestKey);
    }
  };

  return {
    /**
     * Evaluates an interaction donation. Returns `donate: true` when the target should be donated,
     * and `deleteFirst: true` when an existing donation's label changed so stale text is cleared.
     */
    recordInteraction(
      donation: ShareTargetDonation,
      nowMs: number,
    ): { readonly donate: boolean; readonly deleteFirst: boolean } {
      const previous = tracked.get(donation.id);
      if (previous !== undefined) {
        const labelChanged =
          previous.title !== donation.title || previous.subtitle !== donation.subtitle;
        if (!labelChanged && nowMs - previous.donatedAtMs < minIntervalMs) {
          return { donate: false, deleteFirst: false };
        }
        tracked.delete(donation.id);
        tracked.set(donation.id, {
          title: donation.title,
          subtitle: donation.subtitle,
          donatedAtMs: nowMs,
        });
        return { donate: true, deleteFirst: labelChanged };
      }
      tracked.set(donation.id, {
        title: donation.title,
        subtitle: donation.subtitle,
        donatedAtMs: nowMs,
      });
      trimOldest();
      return { donate: true, deleteFirst: false };
    },

    /**
     * Reconciles tracked donations against currently known live targets. Returns IDs to delete
     * (removed targets and renamed targets whose stale interaction must be replaced) and updated
     * donations to re-donate with new titles.
     */
    reconcile(
      liveById: ReadonlyMap<string, ShareTargetDonation>,
      nowMs: number,
    ): {
      readonly removedIds: ReadonlyArray<string>;
      readonly updated: ReadonlyArray<ShareTargetDonation>;
    } {
      const removedIds: string[] = [];
      const updated: ShareTargetDonation[] = [];
      for (const [id, entry] of tracked.entries()) {
        const live = liveById.get(id);
        if (live === undefined) {
          tracked.delete(id);
          removedIds.push(id);
          continue;
        }
        if (live.title !== entry.title || live.subtitle !== entry.subtitle) {
          tracked.set(id, {
            title: live.title,
            subtitle: live.subtitle,
            donatedAtMs: nowMs,
          });
          removedIds.push(id);
          updated.push(live);
        }
      }
      return { removedIds, updated };
    },

    has(id: string): boolean {
      return tracked.has(id);
    },

    trackedIds(): ReadonlyArray<string> {
      return [...tracked.keys()];
    },
  };
}

/**
 * Selects a bounded, deduplicated list of Direct Share targets for Android: recent threads first,
 * followed by active projects so both conversations and new-chat project targets appear in the
 * Android share sheet without exceeding shortcut limits.
 */
export function buildAndroidDirectShareTargets(input: {
  readonly threads: ReadonlyArray<ShareTargetDonation>;
  readonly projects: ReadonlyArray<ShareTargetDonation>;
  readonly maxThreads?: number;
  readonly maxProjects?: number;
  readonly maxTotal?: number;
}): ReadonlyArray<ShareTargetDonation> {
  const maxThreads = input.maxThreads ?? 4;
  const maxProjects = input.maxProjects ?? 3;
  const maxTotal = input.maxTotal ?? 6;
  const seen = new Set<string>();
  const selected: ShareTargetDonation[] = [];

  const appendUnique = (items: ReadonlyArray<ShareTargetDonation>, limit: number) => {
    let added = 0;
    for (const item of items) {
      if (selected.length >= maxTotal || added >= limit) break;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      selected.push(item);
      added += 1;
    }
  };

  // Reserve room for up to `maxProjects` when projects exist so threads cannot crowd them out.
  const projectAllowance = Math.min(input.projects.length, maxProjects, maxTotal);
  const threadAllowance = Math.min(maxThreads, Math.max(0, maxTotal - projectAllowance));
  appendUnique(input.threads, threadAllowance);
  appendUnique(input.projects, maxProjects);
  // Fill any unused project slots with remaining threads.
  if (selected.length < maxTotal) {
    appendUnique(input.threads, maxTotal - selected.length);
  }
  return selected;
}

export interface IncomingShareRoutingInput {
  readonly target: IncomingShareTarget | null;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly catalogReady: boolean;
  /** Whether the target's environment is present in the user's saved catalog. */
  readonly hasTargetEnvironment: boolean;
  /** Whether the target environment's snapshot/cache has loaded enough to know if a record exists. */
  readonly targetEnvironmentLoaded: boolean;
  readonly hasThread: boolean;
  readonly hasProject: boolean;
}

/**
 * Resolves where an incoming share should land. Targeted shares skip disambiguation and go
 * straight to their thread or project; missing/deleted targets fall back quietly to New Chat;
 * untargeted shares keep today's Current thread / New chat prompt when a thread is open.
 */
export function resolveIncomingShareRouting(
  input: IncomingShareRoutingInput,
): IncomingShareRouteDecision {
  const { target } = input;
  if (target === null) {
    if (input.activeThreadRef !== null) {
      return {
        kind: "prompt-active-thread-or-new-chat",
        activeThreadRef: input.activeThreadRef,
      };
    }
    return { kind: "new-chat", reason: "untargeted" };
  }

  if (target.kind === "thread") {
    if (input.hasThread) {
      return {
        kind: "thread",
        environmentId: target.environmentId,
        threadId: target.threadId,
      };
    }
    if (!input.catalogReady || (input.hasTargetEnvironment && !input.targetEnvironmentLoaded)) {
      return { kind: "wait-for-catalog" };
    }
    return { kind: "new-chat", reason: "missing-thread" };
  }

  if (input.hasProject) {
    return {
      kind: "project-new-chat",
      environmentId: target.environmentId,
      projectId: target.projectId,
    };
  }
  if (!input.catalogReady || (input.hasTargetEnvironment && !input.targetEnvironmentLoaded)) {
    return { kind: "wait-for-catalog" };
  }
  return { kind: "new-chat", reason: "missing-project" };
}
