import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "@t3tools/shared/proposedPlanText";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import type { Renderer } from "effect/ui";
import type { Html } from "effect/ui/html";
import { msg, type M } from "gt-i18n";
import { ChevronDown, ChevronUp, X } from "lucide";

import type { ThreadRow } from "../../domain/thread/timeline.ts";
import { Button, InputGroup, LucideIcon } from "../../ui/index.ts";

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

// The projection keeps unchanged rows by identity, so a row's text is built once.
const searchTextCache = new WeakMap<ThreadRow, string>();

/** What find searches in a row: the messages and plans, as apps/web's ThreadFind indexes. */
function searchText(row: ThreadRow): string {
  const cached = searchTextCache.get(row);
  if (cached !== undefined) return cached;
  let text = "";
  switch (row._tag) {
    case "UserMessage":
      text = isAttachmentOnlyBootstrapPrompt(row.text) ? "" : row.text;
      break;
    case "AssistantMessage":
    case "SentMessage":
      text = row.text;
      break;
    case "ProposedPlan":
      text = `${proposedPlanTitle(row.markdown) ?? ""}\n${stripDisplayedPlanMarkdown(row.markdown)}`;
      break;
  }
  searchTextCache.set(row, text);
  return text;
}

let last: {
  readonly rows: ReadonlyArray<ThreadRow>;
  readonly query: string;
  readonly result: ThreadFindResult;
} | null = null;

/** Every match of `query` in the loaded rows. The view and update ask for the same pair. */
export function findInRows(rows: ReadonlyArray<ThreadRow>, query: string): ThreadFindResult {
  const needle = query.trim();
  if (needle.length === 0) return EMPTY;
  if (last !== null && last.rows === rows && last.query === needle) return last.result;
  const hits: Array<{ rowId: string; count: number }> = [];
  let total = 0;
  for (const row of rows) {
    const count = countThreadSearchOccurrences(searchText(row), needle);
    if (count === 0) continue;
    hits.push({ rowId: row.id, count });
    total += count;
  }
  const result = { total, hits, rowIds: new Set(hits.map((hit) => hit.rowId)) };
  last = { rows, query: needle, result };
  return result;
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

/** What the find bar shows: its count or status label and which controls work. */
export interface FindBarState {
  readonly label: string;
  /** A search or progressive count is running. */
  readonly busy: boolean;
  readonly failed: boolean;
  readonly noResults: boolean;
  readonly navigationDisabled: boolean;
}

/** The loaded rows' matches as the bar shows them, for a find that searches only those. */
export function localFindBarState(
  rows: ReadonlyArray<ThreadRow>,
  query: string,
  index: number,
): FindBarState & { readonly match: ThreadFindMatch | null } {
  const active = query.trim().length > 0;
  const result = findInRows(rows, active ? query : "");
  const current = clampFindIndex(index, result.total);
  return {
    label: !active ? "" : `${result.total === 0 ? 0 : current + 1}/${result.total}`,
    busy: false,
    failed: false,
    noResults: active && result.total === 0,
    navigationDisabled: result.total === 0,
    match: active ? findMatchAt(result, current) : null,
  };
}

/**
 * apps/web ThreadFindBar: the query field, its count, Retry after a failed search, previous,
 * next and close. Enter steps forward, Shift+Enter back, Escape closes.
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
  return h.div
    .attr("data-thread-find-bar", "")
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
              ({ key, shift, composing }) => {
                if (composing) return undefined;
                if (key === "Enter") return shift ? on.previous : on.next;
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
    );
};
