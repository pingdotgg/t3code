import {
  countThreadSearchOccurrences,
  findThreadSearchOccurrences,
} from "@t3tools/shared/threadSearch";
import { resolveProviderSkillsForCwd } from "@t3tools/client-runtime/providerSkills";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Renderer from "effect/ui/Renderer";
import type * as Html from "effect/ui/html/Html";
import { msg, type M } from "gt-i18n";
import { ChevronDown, ChevronUp, X } from "lucide";

import type { ThreadRow, ThreadSnapshot } from "../../domain/thread/timeline.ts";
import { threadFindText } from "../../queries/LoadThreadFindText.ts";
import type * as ThreadApi from "../../services/ThreadApi.ts";
import { Button, InputGroup, LucideIcon } from "../../ui/index.ts";
import { ServerFindMatch } from "./messages.ts";
import { FindNear } from "../sidebar/messageFind.ts";
import { findBarStep, findStepFromShortcut } from "../../lib/keybindings.ts";
import type { ScrollRequest } from "./ThreadTimeline.ts";

export interface ThreadFindMatch {
  readonly rowId: string;
  readonly occurrence: number;
}

export interface ThreadFindResult {
  readonly total: number;
  /** Rows with a match, in timeline order, each with how many matches it holds. */
  readonly hits: ReadonlyArray<{ readonly rowId: string; readonly count: number }>;
  readonly rowIds: ReadonlySet<string>;
}

const EMPTY: ThreadFindResult = { total: 0, hits: [], rowIds: new Set() };

/**
 * What the shown text depends on, as the server's find reads it: the thread's folder that file
 * chips name paths under, and whether its host opens Windows drive paths (false shows them as code).
 */
export interface FindScope {
  readonly cwd: string | undefined;
  readonly windowsDrivePaths: boolean | undefined;
}

export function findScopeOf(
  config: Pick<ServerConfig, "environment"> | null,
  cwd: string | null | undefined,
): FindScope {
  return {
    cwd: cwd ?? undefined,
    windowsDrivePaths: config?.environment.capabilities.windowsDrivePaths,
  };
}

// The projection keeps unchanged rows by identity, so a row's text is built once per scope.
const searchTextCache = new WeakMap<
  ThreadRow,
  { readonly scope: FindScope; readonly segments: ReadonlyArray<string> }
>();

/** What find searches in a row: the text it shows, as the server's find indexes it for apps/web. */
function searchText(
  row: ThreadRow,
  text: NonNullable<ReturnType<typeof threadFindText>>,
  scope: FindScope,
): ReadonlyArray<string> {
  const cached = searchTextCache.get(row);
  if (
    cached !== undefined &&
    cached.scope.cwd === scope.cwd &&
    cached.scope.windowsDrivePaths === scope.windowsDrivePaths
  ) {
    return cached.segments;
  }
  const { searchableMessageSegments, searchablePlanSegments } = text;
  const { cwd, windowsDrivePaths } = scope;
  let segments: ReadonlyArray<string> = [];
  switch (row._tag) {
    case "UserMessage":
    case "SentMessage":
      segments =
        searchableMessageSegments(
          { role: "user", text: row.text, streaming: false },
          cwd,
          undefined,
          undefined,
          windowsDrivePaths,
        ) ?? [];
      break;
    case "AssistantMessage":
      segments =
        searchableMessageSegments(
          { role: "assistant", text: row.text, streaming: row.streaming },
          cwd,
          undefined,
          undefined,
          windowsDrivePaths,
        ) ?? [];
      break;
    case "ProposedPlan":
      segments = searchablePlanSegments(row.markdown, cwd, undefined, windowsDrivePaths);
      break;
  }
  searchTextCache.set(row, { scope, segments });
  return segments;
}

let last: {
  readonly rows: ReadonlyArray<ThreadRow>;
  readonly query: string;
  readonly scope: FindScope;
  readonly result: ThreadFindResult;
} | null = null;

/**
 * Every match of `query` in the loaded rows. The view and update ask for the same pair. None until
 * `LoadThreadFindText` has loaded find's text extraction.
 */
export function findInRows(
  rows: ReadonlyArray<ThreadRow>,
  query: string,
  scope: FindScope,
): ThreadFindResult {
  const needle = query.trim();
  const text = threadFindText();
  if (needle.length === 0 || text === null) return EMPTY;
  if (
    last !== null &&
    last.rows === rows &&
    last.query === needle &&
    last.scope.cwd === scope.cwd &&
    last.scope.windowsDrivePaths === scope.windowsDrivePaths
  ) {
    return last.result;
  }
  const hits: Array<{ rowId: string; count: number }> = [];
  let total = 0;
  for (const row of rows) {
    const count = searchText(row, text, scope).reduce(
      (sum, segment) => sum + countThreadSearchOccurrences(segment, needle),
      0,
    );
    if (count === 0) continue;
    hits.push({ rowId: row.id, count });
    total += count;
  }
  const result = { total, hits, rowIds: new Set(hits.map((hit) => hit.rowId)) };
  last = { rows, query: needle, scope, result };
  return result;
}

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/** How many letters and digits `a` and `b` share walking from `aAt` and `bAt`, skipping the rest. */
function sharedRun(a: string, aAt: number, b: string, bAt: number, step: 1 | -1): number {
  let shared = 0;
  for (;;) {
    while (aAt >= 0 && aAt < a.length && !WORD_CHARACTER.test(a.charAt(aAt))) aAt += step;
    while (bAt >= 0 && bAt < b.length && !WORD_CHARACTER.test(b.charAt(bAt))) bAt += step;
    if (aAt < 0 || aAt >= a.length || a.charAt(aAt) !== b.charAt(bAt)) return shared;
    shared++;
    aAt += step;
    bAt += step;
  }
}

/**
 * apps/web's server startOccurrence: the hit in a row that reads most like a search snippet's.
 * The snippet is cut from the message's source, which the shown text differs from, so its hit is
 * the one sharing the most letters and digits on both sides.
 */
function nearOccurrence(segments: ReadonlyArray<string>, query: string, near: FindNear): number {
  // Hits are numbered per segment, but a snippet reads on past a paragraph or heading.
  const whole = segments.join("\n");
  let best = { occurrence: 0, shared: 0 };
  let occurrence = 0;
  let base = 0;
  for (const text of segments) {
    const lengths: Array<number> = [];
    const offsets = findThreadSearchOccurrences(text, query, lengths);
    for (const [index, offset] of offsets.entries()) {
      const at = base + offset;
      const shared =
        sharedRun(near.before, near.before.length - 1, whole, at - 1, -1) +
        sharedRun(near.after, 0, whole, at + (lengths[index] ?? query.length), 1);
      if (shared > best.shared) best = { occurrence, shared };
      occurrence++;
    }
    base += text.length + 1;
  }
  return best.occurrence;
}

export function clampFindIndex(index: number, total: number): number {
  return total === 0 ? 0 : Math.min(Math.max(0, index), total - 1);
}

export function stepFindIndex(index: number, total: number, delta: number): number {
  return total === 0 ? 0 : (((clampFindIndex(index, total) + delta) % total) + total) % total;
}

/** The row and in-row occurrence of the `index`th match. */
export function findMatchAt(result: ThreadFindResult, index: number): ThreadFindMatch | null {
  let remaining = clampFindIndex(index, result.total);
  for (const hit of result.hits) {
    if (remaining < hit.count) return { rowId: hit.rowId, occurrence: remaining };
    remaining -= hit.count;
  }
  return null;
}

/**
 * The server's find for the query; `failed` shows "Search failed". While it counts matches the
 * loaded turns lack, find steps through the server's `match`, loading just its turns.
 * `counting`: a progressive find sent its first match and is still counting the rest.
 */
export const ServerFind = Schema.NullOr(
  Schema.Struct({
    query: Schema.String,
    total: Schema.Number,
    failed: Schema.Boolean,
    match: Schema.NullOr(ServerFindMatch),
    counting: Schema.Boolean,
  }),
);
export type ServerFind = typeof ServerFind.Type;

/**
 * The Model fields a thread's find keeps, in ThreadView and in a side chat alike: apps/web gives
 * both the same ChatView find.
 */
export interface FindModel {
  readonly findOpen: boolean;
  readonly findQuery: string;
  readonly findIndex: number;
  /** Bumped by each find search or step, so the same match can be revealed again. */
  readonly findNavigation: number;
  readonly findAnnouncement: string;
  readonly findServer: ServerFind;
  /** The server find match whose turns are loading; revealed once they land in the snapshot. */
  readonly findRevealEntryId: string | null;
  readonly scrollRequest: ScrollRequest;
  /** ThreadView's follow of the live end, which a jump to a match lets go of. */
  readonly followRelease?: "following" | "navigated" | "away";
}

export const closedFind = {
  findOpen: false,
  findQuery: "",
  findIndex: 0,
  findServer: null,
  findRevealEntryId: null,
  findAnnouncement: "",
} as const;

/** Where a find starts: a message, at its hit that reads most like `near` when given. */
export interface FindStartAt {
  readonly entryId: string;
  readonly near?: FindNear | undefined;
}

/** One server search: from `start` (the first match when null; -1 offset is the newest). */
export interface FindSearch {
  readonly query: string;
  readonly start: {
    readonly entryId: string;
    readonly occurrence: number;
    readonly near?: FindNear | undefined;
  } | null;
  readonly offset: number;
  /** Typing settles before the server searches; a step does not wait. */
  readonly debounce: boolean;
}

/** How the server searches: apps/web's ChatView find options. */
const FindServerArgs = {
  /** The server's `threadFindProgressive`: its first match comes before the full count. */
  progressive: Schema.Boolean,
  theme: Schema.Literals(["dark", "light"]),
  /** The reader's "None selected", which answered question cards show and the server counts. */
  noneSelectedLabel: Schema.String,
  /** A server that labels skills itself (`threadFindServerSkills`) reads this provider's. */
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  /** An older server is told the skill labels; null where the server reads them. */
  skills: Schema.NullOr(
    Schema.Array(
      Schema.Struct({ name: Schema.String, displayName: Schema.optional(Schema.String) }),
    ),
  ),
};
export type FindServer = Schema.Struct.Type<typeof FindServerArgs>;

/** The args of a component's find Command: a search, its thread, and how the server answers. */
export const FindSearchArgs = {
  threadId: ThreadId,
  query: Schema.String,
  start: Schema.NullOr(
    Schema.Struct({
      entryId: Schema.String,
      occurrence: Schema.Number,
      near: Schema.optional(FindNear),
    }),
  ),
  offset: Schema.Number,
  debounce: Schema.Boolean,
  ...FindServerArgs,
};

/**
 * apps/web's find options: the thread's provider labels the skills a message names, read by the
 * server where it can, and otherwise sent from the provider's skills for the thread's folder.
 */
export function findServerOf(
  config: ServerConfig | null,
  thread: {
    readonly theme: "dark" | "light";
    readonly provider: ProviderInstanceId | null | undefined;
    readonly cwd: string | null;
    readonly noneSelectedLabel: string;
  },
): FindServer {
  const providerInstanceId = thread.provider ?? null;
  const provider = config?.providers.find((entry) => entry.instanceId === providerInstanceId);
  return {
    progressive: config?.threadFindProgressive === true,
    theme: thread.theme,
    noneSelectedLabel: thread.noneSelectedLabel,
    providerInstanceId,
    skills:
      config?.threadFindServerSkills === true
        ? null
        : (provider === undefined ? [] : resolveProviderSkillsForCwd(provider, thread.cwd)).map(
            ({ name, displayName }) => ({
              name,
              ...(displayName === undefined ? {} : { displayName }),
            }),
          ),
  };
}

export interface FindResult {
  readonly query: string;
  readonly total: number;
  readonly match: ServerFindMatch | null;
  readonly complete: boolean;
}

/** The server's find over the whole thread, loaded history or not. */
export function threadFindResults(
  api: ThreadApi.ThreadApi["Service"],
  args: FindSearch & FindServer & { readonly threadId: ThreadId },
) {
  const { threadId, query, start, offset, debounce, progressive, theme } = args;
  const { providerInstanceId, skills, noneSelectedLabel } = args;
  const input = {
    threadId,
    query,
    theme,
    noneSelectedLabel,
    ...(start === null
      ? {}
      : {
          start: {
            entryId: start.entryId,
            occurrence: start.occurrence,
            ...(start.near === undefined ? {} : { near: start.near }),
          },
        }),
    ...(offset === 0 ? {} : { offset }),
    ...(skills !== null ? { skills } : providerInstanceId === null ? {} : { providerInstanceId }),
  };
  return Stream.unwrap(
    (debounce ? Effect.sleep("100 millis") : Effect.void).pipe(
      Effect.as(
        progressive ? api.searchThreadStream(input) : Stream.fromEffect(api.searchThread(input)),
      ),
    ),
  ).pipe(
    Stream.map((result): FindResult => ({
      query,
      total: result.totalMatches,
      match:
        result.match === null
          ? null
          : {
              entryId: result.match.entryId,
              runId: result.match.runId,
              occurrence: result.match.occurrence,
              index: result.activeIndex,
            },
      complete: result.complete !== false,
    })),
  );
}

/** Rows the timeline lacks sit above its top, in a gap a jump left, or inside a deferred turn. */
export function hasUnloadedHistory(snapshot: ThreadSnapshot | null): boolean {
  return (
    snapshot !== null &&
    (snapshot.meta.hasEarlier ||
      snapshot.meta.historyGaps.length > 0 ||
      snapshot.meta.deferredTurnFolds > 0)
  );
}

/** The server's find names a message by its message id, any other row by its item id. */
export function entryIdOf(row: ThreadRow): string {
  return row._tag === "UserMessage" || row._tag === "AssistantMessage" ? row.messageId : row.id;
}

export function rowOfEntry(rows: ReadonlyArray<ThreadRow>, entryId: string): string | null {
  return rows.find((row) => entryIdOf(row) === entryId)?.id ?? null;
}

/** The server's selected match, while it counts matches the loaded turns lack. */
export function serverFindMatch(model: FindModel): ServerFindMatch | null {
  const server = model.findServer;
  return model.findOpen && server !== null && server.query === model.findQuery.trim()
    ? server.match
    : null;
}

export function revealFindRow(model: FindModel, rowId: string) {
  return {
    findNavigation: model.findNavigation + 1,
    scrollRequest: { rowId, nonce: model.scrollRequest.nonce + 1, align: "center" as const },
    // apps/web: the jump moves the reader as their own scroll does, so landing short of the end
    // lets go of the live end.
    ...(model.followRelease === "following" ? { followRelease: "navigated" as const } : {}),
  };
}

/** What the find selects: the server's selection while it has one, else the loaded matches. */
export function findView(model: FindModel, snapshot: ThreadSnapshot | null, scope: FindScope) {
  const rows = snapshot?.rows ?? [];
  const active = model.findOpen && model.findQuery.trim().length > 0;
  const local = findInRows(rows, active ? model.findQuery : "", scope);
  const server = serverFindMatch(model);
  if (active && server !== null) {
    const rowId = rowOfEntry(rows, server.entryId);
    return {
      active,
      total: model.findServer?.total ?? 0,
      index: server.index,
      match: rowId === null ? null : { rowId, occurrence: server.occurrence },
    };
  }
  const index = clampFindIndex(model.findIndex, local.total);
  return { active, total: local.total, index, match: findMatchAt(local, index) };
}

function findSelection(
  model: FindModel,
  rows: ReadonlyArray<ThreadRow>,
  query: string,
  index: number,
  scope: FindScope,
) {
  const match = findMatchAt(findInRows(rows, query, scope), index);
  return {
    findIndex: index,
    ...(match === null
      ? { findNavigation: model.findNavigation + 1 }
      : revealFindRow(model, match.rowId)),
  };
}

/** Whether the server has yet to answer for turns the client has not loaded. */
function findAwaitsServer(model: FindModel, snapshot: ThreadSnapshot | null): boolean {
  return (
    hasUnloadedHistory(snapshot) &&
    (model.findServer === null || model.findServer.query !== model.findQuery.trim())
  );
}

/**
 * apps/web ThreadFindBar's label and controls: "Searching…" while the server searches turns not
 * loaded, "Search failed" with a retry, else the selected match of all.
 */
export function findBarState(
  model: FindModel,
  snapshot: ThreadSnapshot | null,
  scope: FindScope,
  m: M,
) {
  const find = findView(model, snapshot, scope);
  const searching = find.active && findAwaitsServer(model, snapshot);
  const current = model.findServer !== null && model.findServer.query === model.findQuery.trim();
  const failed = find.active && current && model.findServer?.failed === true;
  // apps/web's progressive find: the first match shows as "1/…" while the server counts.
  const counting = find.active && current && model.findServer?.counting === true;
  const label = !find.active
    ? ""
    : failed
      ? m(msg("Search failed"))
      : searching
        ? m(msg("Searching…"))
        : counting
          ? "1/…"
          : `${find.total === 0 ? 0 : find.index + 1}/${find.total}`;
  return {
    ...find,
    searching,
    counting,
    failed,
    label,
    busy: searching || counting,
    noResults: find.active && !searching && !failed && !counting && find.total === 0,
    navigationDisabled: find.total === 0 || searching || counting,
  };
}

/** The bar's label for its live region, once per search or step (apps/web). */
export function findAnnouncementPatch(
  model: FindModel,
  snapshot: ThreadSnapshot | null,
  scope: FindScope,
  m: M,
) {
  const label = findBarState(model, snapshot, scope, m).label;
  return label === model.findAnnouncement ? null : { findAnnouncement: label };
}

/**
 * A new find query: matches in the loaded turns at once, starting at the first one on screen as
 * apps/web does, and a server search for turns not loaded.
 */
export function searchFindPlan(
  model: FindModel,
  snapshot: ThreadSnapshot | null,
  scope: FindScope,
  value: string,
  /** The first row on screen, where the search starts. */
  firstVisibleRowId: string | null,
  /** A message to start at instead of the first turn on screen. */
  start?: FindStartAt,
): { readonly patch: Partial<FindModel>; readonly search: FindSearch | null } {
  const rows = snapshot?.rows ?? [];
  const result = findInRows(rows, value, scope);
  const startEntryId = start?.entryId;
  const startRow = startEntryId === undefined ? firstVisibleRowId : rowOfEntry(rows, startEntryId);
  const firstVisible = rows.findIndex((row) => row.id === startRow);
  const rowIndex = new Map(rows.map((row, index) => [row.id, index]));
  let index = 0;
  for (const hit of result.hits) {
    if ((rowIndex.get(hit.rowId) ?? 0) >= firstVisible) break;
    index += hit.count;
  }
  const near = start?.near;
  const startHit =
    near === undefined ? undefined : result.hits.find((hit) => hit.rowId === startRow);
  const text = threadFindText();
  const nearRow = startHit === undefined ? undefined : rows.find((row) => row.id === startRow);
  if (startHit !== undefined && near !== undefined && nearRow !== undefined && text !== null) {
    index += Math.min(
      nearOccurrence(searchText(nearRow, text, scope), value.trim(), near),
      startHit.count - 1,
    );
  }
  const selected = index >= result.total ? 0 : index;
  const query = value.trim();
  const patch = {
    findQuery: value,
    findServer: null,
    findRevealEntryId: null,
    ...findSelection(model, rows, value, selected, scope),
  };
  if (query.length === 0 || !hasUnloadedHistory(snapshot)) return { patch, search: null };
  // Only history the client has not loaded needs the server: it counts from the local
  // selection, or, with none loaded, picks the newest match.
  // A start message not loaded yet is found by the server, from that message.
  if (startEntryId !== undefined && startRow === null) {
    return {
      patch,
      search: {
        query,
        start: { entryId: startEntryId, occurrence: 0, ...(near === undefined ? {} : { near }) },
        offset: 0,
        debounce: false,
      },
    };
  }
  const local = findMatchAt(result, selected);
  const row = local === null ? undefined : rows.find((r) => r.id === local.rowId);
  return {
    patch,
    search: {
      query,
      start:
        local === null || row === undefined
          ? null
          : { entryId: entryIdOf(row), occurrence: local.occurrence },
      offset: local === null ? -1 : 0,
      debounce: true,
    },
  };
}

/** Next or previous match: locally, or through the server while it holds the selection. */
export function stepFindPlan(
  model: FindModel,
  snapshot: ThreadSnapshot | null,
  scope: FindScope,
  delta: number,
):
  | { readonly _tag: "Local"; readonly patch: Partial<FindModel> }
  | { readonly _tag: "Server"; readonly search: FindSearch }
  | null {
  const match = serverFindMatch(model);
  // apps/web: steps wait for the count.
  if (model.findServer?.counting === true && match !== null) return null;
  if (match === null) {
    const rows = snapshot?.rows ?? [];
    const total = findInRows(rows, model.findQuery, scope).total;
    return {
      _tag: "Local",
      patch:
        total === 0
          ? {}
          : findSelection(
              model,
              rows,
              model.findQuery,
              stepFindIndex(model.findIndex, total, delta),
              scope,
            ),
    };
  }
  return {
    _tag: "Server",
    search: {
      query: model.findQuery.trim(),
      start: { entryId: match.entryId, occurrence: match.occurrence },
      offset: delta,
      debounce: false,
    },
  };
}

/**
 * The server's answer: find steps through the loaded turns when they hold every match, else
 * through the server's match, loading its turns (`loadThroughEntryId`) when they are not loaded.
 * `settled`: the count is final, so the bar announces it.
 */
export function receivedFindPlan(
  model: FindModel,
  snapshot: ThreadSnapshot | null,
  scope: FindScope,
  { query, total, match, complete }: FindResult,
): {
  readonly patch: Partial<FindModel>;
  readonly settled: boolean;
  readonly loadThroughEntryId: string | null;
  readonly loadThroughRunId: RunId | null;
} | null {
  if (query !== model.findQuery.trim()) return null;
  const rows = snapshot?.rows ?? [];
  const counting = !complete;
  if (match === null || (complete && total <= findInRows(rows, query, scope).total)) {
    return {
      patch: {
        findServer: { query, total, failed: false, match: null, counting },
        findRevealEntryId: null,
      },
      settled: !counting,
      loadThroughEntryId: null,
      loadThroughRunId: null,
    };
  }
  const server = { findServer: { query, total, failed: false, match, counting } };
  const previous = serverFindMatch(model);
  // The count growing leaves the selected match where it is.
  if (
    previous !== null &&
    previous.entryId === match.entryId &&
    previous.occurrence === match.occurrence
  ) {
    return {
      patch: server,
      settled: !counting,
      loadThroughEntryId: null,
      loadThroughRunId: null,
    };
  }
  const rowId = rowOfEntry(rows, match.entryId);
  // apps/web jumps straight to an old match: only the turns around it load.
  return rowId === null
    ? {
        patch: { ...server, findRevealEntryId: match.entryId },
        settled: !counting,
        loadThroughEntryId: match.entryId,
        loadThroughRunId: match.runId,
      }
    : {
        patch: { ...server, findRevealEntryId: null, ...revealFindRow(model, rowId) },
        settled: !counting,
        loadThroughEntryId: null,
        loadThroughRunId: null,
      };
}

export function failedFindPatch(model: FindModel, query: string): Partial<FindModel> | null {
  return query !== model.findQuery.trim()
    ? null
    : { findServer: { query, total: 0, failed: true, match: null, counting: false } };
}

/** The server's match whose turns were loading, revealed once they land in the snapshot. */
export function landedFindPatch(
  model: FindModel,
  snapshot: ThreadSnapshot,
): Partial<FindModel> | null {
  const pending = model.findRevealEntryId;
  const landed = pending === null ? null : rowOfEntry(snapshot.rows, pending);
  return landed === null ? null : { findRevealEntryId: null, ...revealFindRow(model, landed) };
}

/** What the find bar shows: its count or status label and which controls work. */
export interface FindBarState {
  readonly label: string;
  /** A search or progressive count is running. */
  readonly busy: boolean;
  readonly failed: boolean;
  readonly noResults: boolean;
  readonly navigationDisabled: boolean;
}

/**
 * apps/web ThreadFindBar: the query field, its count, Retry after a failed search, previous,
 * next and close. Enter or Mod+G steps forward, Shift+Enter or Mod+Shift+G back, Escape closes.
 */
export const FindBar = <Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly query: string;
    readonly state: FindBarState;
    /** Spoken once per search or step; the visible count can change as turns stream. */
    readonly announcement: string;
    readonly input: Renderer.Ref<HTMLInputElement>;
    /** Where the bar sits over its timeline. */
    readonly className: string;
    readonly on: {
      readonly changed: (value: string) => Msg;
      readonly next: Msg;
      readonly previous: Msg;
      readonly escape: Msg;
      readonly close: Msg;
      /** A find over loaded turns only cannot fail, so it has nothing to retry. */
      readonly retry?: Msg | undefined;
    };
  },
) => {
  const { state, on } = options;
  return (
    h.div
      .attr("data-thread-find-bar", "")
      // apps/web's findBarStepFromKey: Mod+(Shift+)G steps from anywhere in the bar. Only the
      // innermost handler hears a key, so the field steps on its own.
      .on(
        "keydown",
        (press) => {
          if (press.composing) return undefined;
          const step = findStepFromShortcut(press);
          return step === null ? undefined : step === -1 ? on.previous : on.next;
        },
        { preventDefault: true },
      )
      .class(
        options.className,
        "z-40 transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none",
      )
      .children(
        InputGroup.Root(h, { size: "lg", variant: "find" })
          .attr("role", "search")
          .attr("aria-label", m(msg("Find in thread")))
          .attr("aria-busy", state.busy ? "true" : "false")
          .children(
            h.input
              .attr("type", "search")
              .attr("data-slot", "input-group-control")
              .attr("placeholder", m(msg("Find in thread")))
              .attr("aria-label", m(msg("Find in thread")))
              .attr("maxlength", "200")
              .attr("spellcheck", "false")
              .attr("autocomplete", "off")
              .ref(options.input)
              .class(InputGroup.CONTROL, "text-sm")
              .value(options.query)
              .on("input", ({ value }) => on.changed(value))
              .on(
                "keydown",
                (press) => {
                  if (press.composing) return undefined;
                  const step = findBarStep(press);
                  if (step !== null) return step === -1 ? on.previous : on.next;
                  const { key } = press;
                  if (key === "Escape") return on.escape;
                  return undefined;
                },
                { preventDefault: true },
              ),
            InputGroup.Addon(h, { align: "end" }).children(
              h.span.attr("aria-live", "polite").class("sr-only").children(options.announcement),
              h.span
                .attr("aria-hidden", "true")
                .class(
                  "min-w-10 text-center text-xs tabular-nums",
                  state.noResults ? "text-destructive" : "text-muted-foreground",
                )
                .children(state.label),
              state.failed &&
                on.retry !== undefined &&
                Button(h, { variant: "ghost", size: "xs", onPress: on.retry }).children(
                  m(msg("Retry")),
                ),
              Button(h, {
                variant: "ghost",
                size: "icon-xs",
                disabled: state.navigationDisabled,
                onPress: on.previous,
              })
                .attr("aria-label", m(msg("Previous match")))
                .children(LucideIcon(h, ChevronUp)),
              Button(h, {
                variant: "ghost",
                size: "icon-xs",
                disabled: state.navigationDisabled,
                onPress: on.next,
              })
                .attr("aria-label", m(msg("Next match")))
                .children(LucideIcon(h, ChevronDown)),
              Button(h, { variant: "ghost", size: "icon-xs", onPress: on.close })
                .attr("aria-label", m(msg("Close find")))
                .children(LucideIcon(h, X)),
            ),
          ),
      )
  );
};
