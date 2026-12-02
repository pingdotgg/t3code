import type {
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
} from "@t3tools/contracts";
import type { InlineSkill } from "@t3tools/shared/inlineSkills";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";

import type { TimelineEntry } from "../../session-logic";
import type { ThemeAppearance } from "../../themePalette";
import type { AnychatSource } from "./anychatSource";

/** Loaded anychat timeline entries, source state, and workspace directory searched by local in-thread Find. */
export interface AnychatFindSource {
  readonly status: AnychatSource["status"];
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly error: string | null;
  readonly refresh: () => void;
  readonly cwd: string | undefined;
}

/** Searches loaded anychat message entries locally using the shared thread search matcher, skipping system notices. */
export function anychatFindResult(
  entries: ReadonlyArray<TimelineEntry>,
  input: Pick<OrchestrationV2SearchThreadInput, "query" | "start" | "offset" | "theme"> & {
    readonly cwd: string | undefined;
    readonly skills: readonly InlineSkill[];
  },
): OrchestrationV2SearchThreadResult | null {
  const query = input.query.trim();
  if (query.length === 0) return null;
  const documents = entries.flatMap((entry) => {
    if (entry.kind !== "message" || entry.message.role === "system") return [];
    // The row hides the empty-answer label under files, so find skips it too.
    const segments =
      entry.message.anychatFiles !== undefined && entry.message.text.trim() === ""
        ? []
        : (searchableMessageSegments(entry.message, input.cwd, input.skills, input.theme) ?? []);
    const count = segments.reduce(
      (sum, text) => sum + countThreadSearchOccurrences(text, query),
      0,
    );
    return [{ entryId: entry.id, count }];
  });
  const totalMatches = documents.reduce((sum, document) => sum + document.count, 0);
  const startAt = input.start
    ? documents.findIndex((document) => document.entryId === input.start?.entryId)
    : -1;
  const startIndex =
    startAt < 0
      ? 0
      : documents.slice(0, startAt).reduce((sum, document) => sum + document.count, 0) +
        Math.min(input.start?.occurrence ?? 0, documents[startAt]!.count);
  const activeIndex =
    totalMatches === 0
      ? 0
      : ((((startIndex < totalMatches ? startIndex : 0) + (input.offset ?? 0)) % totalMatches) +
          totalMatches) %
        totalMatches;
  let match: OrchestrationV2SearchThreadResult["match"] = null;
  let before = 0;
  for (const document of documents) {
    if (activeIndex < before + document.count) {
      match = { entryId: document.entryId, runId: null, occurrence: activeIndex - before };
      break;
    }
    before += document.count;
  }
  // No navigation index: each step searches again from the shown match, so an edit never strands it.
  return { snapshotSequence: 0, totalMatches, activeIndex, match };
}

/** Builds a `useThreadFind`-compatible result object by searching loaded anychat entries locally. */
export function anychatFindResults(
  source: AnychatFindSource | null,
  input: {
    readonly open: boolean;
    readonly query: string;
    readonly start: OrchestrationV2SearchThreadInput["start"] | undefined;
    readonly offset: number;
    readonly navigationId: number;
    readonly theme: ThemeAppearance;
    readonly skills: readonly InlineSkill[];
  },
) {
  if (source === null) return null;
  const active = input.open && input.query.trim().length > 0;
  if (!active) {
    return {
      data: null,
      error: null,
      isPending: false,
      navigationId: input.navigationId,
      refresh: source.refresh,
    };
  }
  if (source.status === "pending" || source.status === "loading") {
    return {
      data: null,
      error: null,
      isPending: true,
      navigationId: input.navigationId,
      refresh: source.refresh,
    };
  }
  if (source.status === "error" || source.status === "disabled") {
    return {
      data: null,
      error: source.error ?? "Chat history unavailable",
      isPending: false,
      navigationId: input.navigationId,
      refresh: source.refresh,
    };
  }
  return {
    data: anychatFindResult(source.entries, {
      query: input.query,
      ...(input.start ? { start: input.start } : {}),
      offset: input.offset,
      theme: input.theme,
      cwd: source.cwd,
      skills: input.skills,
    }),
    error: null,
    isPending: false,
    navigationId: input.navigationId,
    refresh: source.refresh,
  };
}
