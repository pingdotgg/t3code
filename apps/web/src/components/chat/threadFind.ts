import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

export type ThreadFindStart = NonNullable<OrchestrationV2SearchThreadInput["start"]>;
export type ThreadFindPositionReader = (query: string) => ThreadFindStart | undefined;

export function buildThreadFindInput({
  threadId,
  query,
  theme,
  start,
  offset,
  skills,
  serverSkills,
  providerInstanceId,
  noneSelectedLabel,
}: {
  readonly threadId: ThreadId;
  readonly query: string;
  readonly theme: "dark" | "light";
  readonly start: ThreadFindStart | undefined;
  readonly offset: number;
  readonly skills: readonly {
    readonly name: string;
    readonly displayName?: string | undefined;
  }[];
  readonly serverSkills: boolean;
  readonly providerInstanceId?: ProviderInstanceId | null | undefined;
  readonly noneSelectedLabel: string;
}): OrchestrationV2SearchThreadInput {
  return {
    threadId,
    query,
    theme,
    noneSelectedLabel,
    ...(start ? { start } : {}),
    ...(offset !== 0 ? { offset } : {}),
    ...(serverSkills
      ? providerInstanceId
        ? { providerInstanceId }
        : {}
      : {
          skills: skills.map(({ name, displayName }) => ({
            name,
            ...(displayName === undefined ? {} : { displayName }),
          })),
        }),
  };
}

export interface ThreadFindMatch {
  readonly entryId: string;
  readonly runId: RunId | null;
  /** Null shows the entry itself, as find has nothing to highlight in it. */
  readonly occurrence: number | null;
}

/**
 * Where find brings the view. Search reads a message's source and find the text on screen, so the
 * message a search result opened can hold no match, as with a code block's language.
 */
export function threadFindTarget(
  match: OrchestrationV2SearchThreadResult["match"] | undefined,
  openedEntryId: string | null,
): ThreadFindMatch | null {
  if (openedEntryId !== null && match?.entryId !== openedEntryId)
    return { entryId: openedEntryId, runId: null, occurrence: null };
  return match ? { ...match, runId: match.runId ?? null } : null;
}

function clampThreadFindIndex(index: number, total: number): number {
  if (total <= 0 || !Number.isFinite(index) || index < 0) return 0;
  return Math.min(Math.trunc(index), total - 1);
}

export function stepThreadFindIndex(index: number, total: number, delta: number): number {
  if (total <= 0) return 0;
  const clamped = clampThreadFindIndex(index, total);
  return (((clamped + delta) % total) + total) % total;
}

/** A null index counts from the message a search result opened, before any match is selected. */
export function formatThreadFindCount(index: number | null, total: number): string {
  if (total <= 0) return "0/0";
  return `${index === null ? 0 : clampThreadFindIndex(index, total) + 1}/${total}`;
}

export interface ThreadFindAnnouncement {
  readonly navigationId: number;
  readonly text: string;
  /** The label shows the outcome of `navigationId`: a count, a search or a failure. */
  readonly settled: boolean;
  /** "Searching…" or a failure: spoken, but a later count for the same navigation is too. */
  readonly provisional: boolean;
}

/**
 * What the find counter's live region says: the settled outcome of each
 * user search or step, once. Background refreshes during streaming keep the
 * navigation, so they stay silent. A new query passes through "Searching…",
 * so its count is spoken even when it equals the last one.
 */
export function nextThreadFindAnnouncement(
  previous: ThreadFindAnnouncement | null,
  next: ThreadFindAnnouncement,
): ThreadFindAnnouncement {
  if (!next.settled) return previous ?? { ...next, text: "" };
  if (previous?.navigationId !== next.navigationId) return next;
  if (previous.settled && !previous.provisional) return previous;
  return previous.text === next.text ? previous : next;
}
