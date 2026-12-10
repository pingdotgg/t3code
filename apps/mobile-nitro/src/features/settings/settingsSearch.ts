import { foldSearchQuery, rankSearchItems, scoreSearchTerms } from "@t3tools/shared/paletteSearch";
import type { Msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

export interface SettingsSearchRow {
  readonly id: string;
  readonly title: string;
  /** What the page holds besides its title, so search finds a setting by its own name: `msg()` keywords. */
  readonly terms?: ReadonlyArray<string | Msg>;
}

export interface SettingsSearchSection<Row extends SettingsSearchRow> {
  readonly title?: string;
  readonly rows: ReadonlyArray<Row>;
}

/**
 * Keeps the rows whose title, section or page contents match `query`, in list order, and drops
 * sections left empty. Matching is the command palette's, like the RN app's settings search.
 */
export function filterSettingsSections<
  Row extends SettingsSearchRow,
  Section extends SettingsSearchSection<Row>,
>(sections: ReadonlyArray<Section>, query: string, resolve: MessageResolver): Section[] {
  const normalized = foldSearchQuery(query);
  const rows = sections.flatMap((section) =>
    section.rows.map((row) => ({ row, section: section.title })),
  );
  const matched =
    normalized === ""
      ? null
      : new Set(
          rankSearchItems(rows, ({ row, section }, options) =>
            scoreSearchTerms(
              normalized,
              [
                row.title,
                ...(section === undefined ? [] : [section]),
                ...(row.terms ?? []).map((term) => resolve(term)),
              ],
              options,
            ),
          ).map(({ item }) => item.row),
        );
  return sections.flatMap((section) => {
    const kept = matched === null ? section.rows : section.rows.filter((row) => matched.has(row));
    return kept.length > 0 ? [{ ...section, rows: kept }] : [];
  });
}
