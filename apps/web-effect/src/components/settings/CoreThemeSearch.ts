import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  importOpenVsxThemeExtension,
  searchOpenVsxThemes,
  type OpenVsxThemeExtension,
} from "@t3tools/shared/openVsxThemes";
import { msg, plural, part } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Alert, Button, SearchInput, Select, Spinner } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { resolveCopy } from "./CoreSettingsForm.ts";
import { CoreIcon } from "./CoreSettingsIcons.ts";
import { CoreThemeDefinition } from "../../domain/settings/CoreThemes.ts";

// apps/web's ThemeSearchSection: search Open VSX for open-source color themes and install one as
// a theme collection. Searching waits for typing to settle; a newer search replaces one in flight.

const SEARCH_DEBOUNCE = "350 millis";
const SUGGESTED_SEARCHES = ["Dracula", "Catppuccin", "Nord", "Tokyo Night"];

const ThemeSort = Schema.Literals(["downloadCount", "rating", "timestamp", "relevance"]);
type ThemeSort = typeof ThemeSort.Type;
const isThemeSort = Schema.is(ThemeSort);

const SORT_LABELS: Record<ThemeSort, string> = {
  downloadCount: msg("Most downloaded"),
  rating: msg("Best rated"),
  timestamp: msg("Newest"),
  relevance: msg("Most relevant"),
};

const Extension = Schema.Struct({
  id: Schema.String,
  collectionId: Schema.String,
  name: Schema.String,
  publisher: Schema.String,
  description: Schema.String,
  downloadCount: Schema.Number,
  iconUrl: Schema.NullOr(Schema.String),
  sourceUrl: Schema.NullOr(Schema.String),
  manifestUrl: Schema.String,
  sha256Url: Schema.String,
  vsixUrl: Schema.String,
  version: Schema.String,
  license: Schema.String,
});

const DOWNLOAD_FORMAT = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});

const toCoreTheme = Schema.decodeUnknownSync(CoreThemeDefinition);

export const ThemeSearchMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { value: Schema.String },
  PressedSearchKey: { key: Schema.String },
  PickedSuggestion: { query: Schema.String },
  RequestedOpenSortSelect: {},
  RequestedCloseSortSelect: {},
  PickedSortSelectChoice: { value: Schema.String },
  SucceededSearchThemes: { key: Schema.String, results: Schema.Array(Extension) },
  FailedSearchThemes: { key: Schema.String, message: Schema.String },
  PressedInstall: { id: Schema.String },
  SucceededInstallTheme: { collectionId: Schema.String, themes: Schema.Array(CoreThemeDefinition) },
  FailedInstallTheme: { message: Schema.String },
});
export type ThemeSearchMessage = typeof ThemeSearchMessage.Type;

export const ThemeSearchEvents = UiSchema.TaggedEnum({
  InstalledCollection: {
    collectionId: Schema.String,
    themes: Schema.Array(CoreThemeDefinition),
  },
});

class SearchThemes extends Command.Service<SearchThemes>()("t3/settingsCore/SearchThemes", {
  args: { query: Schema.String, sortBy: ThemeSort, key: Schema.String, locale: Schema.String },
  success: ThemeSearchMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ query, sortBy, key, locale }) =>
      Effect.sleep(SEARCH_DEBOUNCE).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: (signal) =>
              searchOpenVsxThemes(query, { signal, sortBy, resolve: messagesFor(locale) }),
            catch: (cause) =>
              thrownErrorMessage(cause, messagesFor(locale)) ?? msg("Open VSX search failed."),
          }),
        ),
        Effect.match({
          onSuccess: (results) => ThemeSearchMessage.SucceededSearchThemes({ key, results }),
          onFailure: (message) => ThemeSearchMessage.FailedSearchThemes({ key, message }),
        }),
      ),
    ),
  );
}

class InstallTheme extends Command.Service<InstallTheme>()("t3/settingsCore/InstallTheme", {
  args: { extension: Extension, locale: Schema.String },
  success: ThemeSearchMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ extension, locale }) =>
      Effect.tryPromise({
        try: (signal) =>
          importOpenVsxThemeExtension(
            extension as OpenVsxThemeExtension,
            signal,
            messagesFor(locale),
          ),
        catch: (cause) =>
          thrownErrorMessage(cause, messagesFor(locale)) ?? msg("That theme could not be added."),
      }).pipe(
        Effect.flatMap((themes) =>
          Effect.try({
            try: () => themes.map((theme) => toCoreTheme(theme)),
            catch: () => msg("That theme could not be added."),
          }),
        ),
        Effect.match({
          onSuccess: (themes) =>
            ThemeSearchMessage.SucceededInstallTheme({
              collectionId: extension.collectionId,
              themes,
            }),
          onFailure: (message) => ThemeSearchMessage.FailedInstallTheme({ message }),
        }),
      ),
    ),
  );
}

const Model = Schema.Struct({
  query: Schema.String,
  sortBy: ThemeSort,
  sortOpen: Schema.Boolean,
  /** The query and sort the shown results belong to. */
  shownKey: Schema.NullOr(Schema.String),
  searchingKey: Schema.NullOr(Schema.String),
  results: Schema.NullOr(Schema.Array(Extension)),
  error: Schema.NullOr(Schema.String),
  installingId: Schema.NullOr(Schema.String),
});
type Model = typeof Model.Type;

const keyOf = (query: string, sortBy: ThemeSort) => `${query.trim()}\u0000${sortBy}`;

const ThemeSearchBase = Html.component({
  name: "ThemeSearch",
  props: Schema.Struct({
    /** Collections already installed, which offer Update instead of Install. */
    installedCollections: Schema.Array(Schema.String),
  }),
  model: Model,
  message: ThemeSearchMessage,
  events: ThemeSearchEvents,
  reads: { i18n: I18n },
  restore: (model) => ({ ...model, searchingKey: null, installingId: null, sortOpen: false }),
}).make({
  init: ($) =>
    $.set({
      query: "",
      sortBy: "downloadCount",
      sortOpen: false,
      shownKey: null,
      searchingKey: null,
      results: null,
      error: null,
      installingId: null,
    }),
  update: (() => {
    const search = (
      $: {
        readonly model: Model;
        readonly reads: { readonly i18n: { readonly locale: string } };
      },
      query: string,
      sortBy: ThemeSort,
    ) => {
      const key = keyOf(query, sortBy);
      return SearchThemes.make({
        query: query.trim(),
        sortBy,
        key,
        locale: $.reads.i18n.locale,
      });
    };
    return {
      UpdatedQuery: ($, { value }) => {
        if (value.trim() === "") {
          return $.evolve({
            query: value,
            results: null,
            shownKey: null,
            searchingKey: null,
            error: null,
          });
        }
        const key = keyOf(value, $.model.sortBy);
        if (key === keyOf($.model.query, $.model.sortBy)) return $.evolve({ query: value });
        return $.evolve({ query: value, searchingKey: key }).run(search($, value, $.model.sortBy));
      },
      PressedSearchKey: ($, { key }) => {
        if (key === "Escape") {
          return $.evolve({
            query: "",
            results: null,
            shownKey: null,
            searchingKey: null,
            error: null,
          });
        }
        if ($.model.query.trim() === "" || $.model.installingId !== null) return $;
        return $.evolve({ searchingKey: keyOf($.model.query, $.model.sortBy), error: null }).run(
          search($, $.model.query, $.model.sortBy),
        );
      },
      PickedSuggestion: ($, { query }) =>
        $.evolve({ query, searchingKey: keyOf(query, $.model.sortBy), error: null }).run(
          search($, query, $.model.sortBy),
        ),
      RequestedOpenSortSelect: ($) => $.evolve({ sortOpen: true }),
      RequestedCloseSortSelect: ($) => $.evolve({ sortOpen: false }),
      PickedSortSelectChoice: ($, { value }) => {
        if (!isThemeSort(value)) return $.evolve({ sortOpen: false });
        const key = keyOf($.model.query, value);
        return $.evolve({ sortOpen: false, sortBy: value, searchingKey: key, error: null }).run(
          search($, $.model.query, value),
        );
      },
      SucceededSearchThemes: ($, { key, results }) =>
        key === $.model.searchingKey ? $.evolve({ results, shownKey: key, searchingKey: null }) : $,
      FailedSearchThemes: ($, { key, message }) =>
        key === $.model.searchingKey
          ? $.evolve({ results: null, shownKey: null, searchingKey: null, error: message })
          : $,
      PressedInstall: ($, { id }) => {
        const extension = $.model.results?.find((candidate) => candidate.id === id);
        if (!extension || $.model.installingId !== null) return $;
        return $.evolve({ installingId: id, error: null }).run(
          InstallTheme.make({ extension, locale: $.reads.i18n.locale ?? "" }),
        );
      },
      SucceededInstallTheme: ($, { collectionId, themes }) =>
        $.evolve({ installingId: null }).emit(
          ThemeSearchEvents.InstalledCollection({ collectionId, themes }),
        ),
      FailedInstallTheme: ($, { message }) => $.evolve({ installingId: null, error: message }),
    };
  })(),
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const searching = model.searchingKey !== null;
    const busy = model.installingId !== null;
    const results = model.results;
    return h.section
      .attr("aria-labelledby", "theme-search-heading")
      .class("space-y-3")
      .children(
        h.div.children(
          h.h3
            .attr("id", "theme-search-heading")
            .class("text-sm font-medium")
            .children(m(msg("Search community themes"))),
          h.p
            .class("mt-0.5 text-xs text-muted-foreground")
            .children(m(msg("Find open-source themes from Open VSX."))),
        ),
        SearchInput(h, {
          value: model.query,
          onUpdate: (value) => ThemeSearchMessage.UpdatedQuery({ value }),
          label: m(msg("Search Open VSX themes")),
          placeholder: m(msg("Search themes...")),
          size: "lg",
          busy: searching,
          clearOnEscape: true,
          onEnter: searching ? undefined : ThemeSearchMessage.PressedSearchKey({ key: "Enter" }),
          autoFocus: true,
          resolve: m,
        }),
        !searching || results !== null
          ? h.div
              .class("flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between")
              .children(
                h.div.class("flex min-w-0 flex-wrap items-center gap-1.5").children(
                  h.p.class("text-xs text-muted-foreground").children(m(msg("Popular"))),
                  SUGGESTED_SEARCHES.map((suggestion) =>
                    Button(h, {
                      variant: "ghost",
                      size: "xs",
                      disabled: busy,
                      onPress: ThemeSearchMessage.PickedSuggestion({ query: suggestion }),
                    })
                      .key(suggestion)
                      .children(suggestion),
                  ),
                ),
                results && results.length > 0
                  ? h.div.class("flex shrink-0 items-center justify-end gap-2").children(
                      h.p.class("text-xs text-muted-foreground").children(m(msg("Sort"))),
                      Select.Root(h, {
                        props: {
                          open: model.sortOpen,
                          items: ThemeSort.literals.map((value) => ({
                            value,
                            label: m(SORT_LABELS[value]),
                          })),
                          value: model.sortBy,
                          disabled: busy,
                          align: "end",
                          alignItemWithTrigger: false,
                        },
                        onEmit: Select.events(h, {
                          onOpen: () => ThemeSearchMessage.RequestedOpenSortSelect(),
                          onClose: () => ThemeSearchMessage.RequestedCloseSortSelect(),
                          onPick: (value) => ThemeSearchMessage.PickedSortSelectChoice({ value }),
                        }),
                        view: (select) =>
                          h.div.class("contents").children(
                            Select.Trigger(h, select, { size: "sm", width: "w-40" }).attr(
                              "aria-label",
                              m(msg("Sort themes")),
                            ),
                            Select.Content(h, select, {
                              children: ThemeSort.literals.map((value) =>
                                Select.Item(h, select, {
                                  value,
                                  label: m(SORT_LABELS[value]),
                                }).key(value),
                              ),
                            }),
                          ),
                      }),
                    )
                  : null,
              )
          : null,
        h.div
          .attr("role", "status")
          .class("sr-only")
          .children(
            searching
              ? m(msg("Searching themes..."))
              : results
                ? m(
                    msg`${plural({ count: results.length }, { one: part`${{ count: results.length }} supported theme found.`, other: part`${{ count: results.length }} supported themes found.` })}`,
                  )
                : "",
          ),
        model.error
          ? Alert(h, { variant: "error" })
              .attr("aria-live", "polite")
              .children(resolveCopy(m, model.error))
          : null,
        searching && results === null
          ? h.div
              .class(
                "flex min-h-20 items-center justify-center gap-2 text-sm text-muted-foreground",
              )
              .children(Spinner(h), m(msg("Searching themes...")))
          : null,
        results === null
          ? null
          : results.length === 0
            ? h.div
                .class(
                  "flex min-h-40 flex-col items-center justify-center rounded-2xl border border-dashed text-center",
                )
                .children(
                  h.p
                    .class("text-sm font-medium")
                    .children(m(msg("No supported open-source themes found"))),
                  h.p
                    .class("mt-1 text-xs text-muted-foreground")
                    .children(m(msg("Try a broader search."))),
                )
            : h.div.class("grid gap-2 sm:grid-cols-2").children(
                results.map((extension) => {
                  const installing = model.installingId === extension.id;
                  const installed = h.props.installedCollections.includes(extension.collectionId);
                  const name = extension.name;
                  return h.article
                    .key(extension.id)
                    .class(
                      "group flex min-w-0 flex-col gap-3 rounded-xl border border-border/70 bg-card/60 p-3 transition-colors hover:bg-accent/20",
                    )
                    .children(
                      h.div
                        .class("flex min-w-0 gap-3")
                        .children(
                          h.div
                            .class(
                              "flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted text-muted-foreground",
                            )
                            .children(
                              extension.iconUrl
                                ? h.img
                                    .attr("alt", "")
                                    .attr("loading", "lazy")
                                    .attr("referrerpolicy", "no-referrer")
                                    .attr("src", extension.iconUrl)
                                    .class("size-full object-cover")
                                : CoreIcon(h, "paintbrush", 16),
                            ),
                          h.div
                            .class("min-w-0 flex-1")
                            .children(
                              h.h4
                                .attr("dir", "auto")
                                .class("truncate text-sm font-medium")
                                .children(name),
                              h.p
                                .class("truncate text-xs text-muted-foreground")
                                .children(
                                  `${extension.publisher} · `,
                                  m(
                                    msg`${plural({ count: extension.downloadCount }, { one: part`${{ formatted: DOWNLOAD_FORMAT.format(extension.downloadCount) }} download`, other: part`${{ formatted: DOWNLOAD_FORMAT.format(extension.downloadCount) }} downloads` })}`,
                                  ),
                                ),
                            ),
                        ),
                      h.p
                        .attr("dir", "auto")
                        .class("line-clamp-2 min-h-8 text-xs leading-4 text-muted-foreground")
                        .children(
                          extension.description ||
                            m(msg("A community color theme for your editor.")),
                        ),
                      h.div.class("mt-auto flex items-center justify-between gap-2").children(
                        h.div.class("flex min-w-0 items-center gap-2").children(
                          extension.sourceUrl
                            ? h.a
                                .attr("href", extension.sourceUrl)
                                .attr("target", "_blank")
                                .attr("rel", "noreferrer")
                                .attr("aria-label", m(msg`View source for ${{ name }}`))
                                .class(
                                  "inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
                                )
                                .children(Icons.externalLink(h, 14))
                            : null,
                        ),
                        Button(h, {
                          variant: "outline",
                          size: "xs",
                          disabled: busy,
                          onPress: ThemeSearchMessage.PressedInstall({ id: extension.id }),
                        })
                          .attr(
                            "aria-label",
                            installed
                              ? installing
                                ? m(msg`Updating ${{ name }}`)
                                : m(msg`Update ${{ name }}`)
                              : installing
                                ? m(msg`Installing ${{ name }}`)
                                : m(msg`Install ${{ name }}`),
                          )
                          .children(
                            installing
                              ? Spinner(h)
                              : installed
                                ? Icons.refreshCw(h, 14)
                                : Icons.plus(h, 14),
                            installing
                              ? installed
                                ? m(msg("Updating..."))
                                : m(msg("Installing..."))
                              : installed
                                ? m(msg("Update"))
                                : m(msg("Install")),
                          ),
                      ),
                    );
                }),
              ),
      );
  },
});

export const ThemeSearch = ThemeSearchBase.pipe(
  Component.provide(SearchThemes.layer),
  Component.provide(InstallTheme.layer),
);
