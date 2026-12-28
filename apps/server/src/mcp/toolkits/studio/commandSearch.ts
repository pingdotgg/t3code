import {
  type RankedStudioCommand,
  rankStudioCommands,
  type StudioCommandInfo,
  suggestStudioCommands,
} from "@t3tools/shared/studioCommands";

import { cut } from "./commandResults.ts";
import type { StudioCommandSummary } from "./tools.ts";

/** Under the 10,000-token house budget (CALL-05), like the other Studio results. */
const MAX_FOUND_CHARS = 20_000;
/** Room for `matched`, `groups`, `suggestions` and `next` beside the commands. */
const ENVELOPE_CHARS = 2_000;
const MAX_FIELD_CHARS = 160;
const MAX_REASON_CHARS = 500;
// A search this narrow is about to call one of them, so its hints come whole.
const WHOLE_HINTS_UP_TO = 10;

interface Search {
  readonly query: string;
  readonly ranked: ReadonlyArray<RankedStudioCommand>;
}

/** Per search, its best match first, then round-robin, so every search gets a turn before any second. */
const pick = (searches: ReadonlyArray<Search>, limit: number) => {
  const chosen = new Map<
    string,
    { readonly found: RankedStudioCommand; readonly search: Search }
  >();
  for (let depth = 0; chosen.size < limit; depth++) {
    const round = searches.filter((search) => depth < search.ranked.length);
    if (round.length === 0) break;
    for (const search of round) {
      const found = search.ranked[depth]!;
      if (chosen.size < limit && !chosen.has(found.command.id))
        chosen.set(found.command.id, { found, search });
    }
  }
  return [...chosen.values()];
};

const shown = (
  command: StudioCommandInfo,
  hint: { readonly whole: boolean; readonly room: number },
): StudioCommandSummary => {
  const params = command.params;
  const max = hint.whole ? Math.max(MAX_FIELD_CHARS, hint.room) : MAX_FIELD_CHARS;
  const hintCut = params !== undefined && params.length > max;
  return {
    id: command.id,
    ...(command.label === undefined ? {} : { label: cut(command.label, MAX_FIELD_CHARS) }),
    ...(command.menu === undefined ? {} : { menu: cut(command.menu, MAX_FIELD_CHARS) }),
    ...(params === undefined ? {} : { params: hintCut ? cut(params, max) : params }),
    ...(hintCut ? { hintCut: true } : {}),
    ...(command.enabled === undefined ? {} : { enabled: command.enabled }),
    ...(command.disabledReason === undefined
      ? {}
      : { disabledReason: cut(command.disabledReason, MAX_REASON_CHARS) }),
  };
};

/**
 * The matches of one search, several, or none (browsing), ranked before any is cut. Exact ids,
 * narrow searches and each search's best hit keep their whole hint as far as the budget allows;
 * the rest get a preview marked `hintCut`.
 */
export const findCommands = (
  catalog: ReadonlyArray<StudioCommandInfo>,
  input: {
    readonly query?: string | undefined;
    readonly queries?: ReadonlyArray<string> | undefined;
  },
  limit: number,
) => {
  const searches: ReadonlyArray<Search> = (input.queries ?? [input.query ?? ""]).map((query) => ({
    query,
    ranked: rankStudioCommands(catalog, query),
  }));
  const grouped = input.queries !== undefined;
  const matched = new Set(
    searches.flatMap((search) => search.ranked.map(({ command }) => command.id)),
  ).size;
  const commands: Array<StudioCommandSummary> = [];
  let size = 0;
  let wholeCut: string | undefined;
  let previewCut: string | undefined;
  for (const { found, search } of pick(searches, limit)) {
    const whole =
      found.exact ||
      search.ranked.length <= WHOLE_HINTS_UP_TO ||
      search.ranked[0]?.command.id === found.command.id;
    const room = MAX_FOUND_CHARS - ENVELOPE_CHARS - size;
    let command = shown(found.command, { whole, room: room - MAX_FIELD_CHARS });
    let length = JSON.stringify(command).length + 1;
    // Escaping can push a whole hint past its room; shorten it by what overflowed.
    if (length > room && whole) {
      command = shown(found.command, { whole, room: 2 * room - length - MAX_FIELD_CHARS });
      length = JSON.stringify(command).length + 1;
    }
    if (length > room) break;
    size += length;
    commands.push(command);
    if (command.hintCut === true) {
      if (whole) wholeCut ??= command.id;
      else previewCut ??= command.id;
    }
  }
  const shownIds = new Set(commands.map((command) => command.id));
  const suggestionsFor = (search: Search) =>
    search.ranked.length === 0 && search.query.trim() !== ""
      ? suggestStudioCommands(catalog, search.query).map((command) => command.id)
      : [];
  const groups = searches.map((search) => {
    const suggestions = suggestionsFor(search);
    return {
      query: search.query,
      matched: search.ranked.length,
      ids: search.ranked.flatMap(({ command }) => (shownIds.has(command.id) ? [command.id] : [])),
      ...(suggestions.length === 0 ? {} : { suggestions }),
    };
  });
  const suggestions = grouped ? [] : (groups[0]?.suggestions ?? []);
  const omitted = matched - commands.length;
  const missed = groups.filter((group) => group.matched === 0);
  const next = [
    omitted > 0
      ? grouped
        ? `Showing ${commands.length} of ${matched}; each group's matched counts its own. Search one query alone, or raise limit, for more.`
        : `Showing ${commands.length} of ${matched}. Search with a more specific query${commands.length < limit ? "" : ", or raise limit"}.`
      : undefined,
    grouped
      ? missed.length === 0
        ? undefined
        : `Nothing matched ${missed.map((group) => JSON.stringify(group.query)).join(", ")}. Check a group's suggestions, or try a shorter or different word.`
      : matched > 0
        ? undefined
        : suggestions.length > 0
          ? "Nothing matched. Check the suggestions, or try a shorter or different word."
          : "Nothing matched. Try a shorter or different word for the action.",
    previewCut === undefined
      ? undefined
      : `Hints marked hintCut are previews; search an exact id, e.g. ${JSON.stringify(previewCut)}, for the whole hint.`,
    wholeCut === undefined
      ? undefined
      : commands.length > 1
        ? `Other matches filled this result, so ${wholeCut}'s hint is cut; search its exact id for the whole hint.`
        : `${wholeCut}'s hint is longer than one result holds, so it ends where hintCut marks.`,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    matched,
    commands,
    ...(suggestions.length === 0 ? {} : { suggestions }),
    ...(grouped ? { groups } : {}),
    truncated: omitted > 0,
    ...(next === "" ? {} : { next }),
  };
};
