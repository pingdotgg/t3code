import { msg, plural, part } from "gt-i18n";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Icons } from "../Icons.ts";
import { CoreLicenseEntry } from "../../domain/settings/CoreSettingsDomain.ts";
import { resolveCopy } from "./CoreSettingsForm.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";

import {
  Button,
  Collapsible,
  Input,
  LinkButton,
  Settings,
  Skeleton,
  Tooltip,
} from "../../ui/index.ts";

// Port of apps/web/src/components/settings/OpenSourceLicenses.tsx.

const OpenSourceLicensesModel = Schema.Struct({
  entries: Schema.NullOr(Schema.Array(CoreLicenseEntry)),
  error: Schema.NullOr(Schema.String),
  query: Schema.String,
  searchOpen: Schema.Boolean,
  openKey: Schema.NullOr(Schema.String),
});

const OpenSourceLicensesMessage = UiSchema.TaggedEnum({
  SucceededLoadLicenses: { entries: Schema.Array(CoreLicenseEntry) },
  FailedLoadLicenses: { message: Schema.String },
  PressedRetry: {},
  PressedSearch: {},
  UpdatedQuery: { value: Schema.String },
  PressedEscapeInSearch: {},
  BlurredSearch: {},
  ToggledEntry: { key: Schema.String },
});

class LoadLicenses extends Command.Service<LoadLicenses>()("t3/settingsCore/LoadLicenses", {
  args: {},
  success: OpenSourceLicensesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return () =>
        api.licenses.pipe(
          Effect.match({
            onSuccess: (entries) =>
              OpenSourceLicensesMessage.SucceededLoadLicenses({ entries: [...entries] }),
            onFailure: (error) =>
              OpenSourceLicensesMessage.FailedLoadLicenses({
                message: SettingsCoreApi.coreErrorText(error),
              }),
          }),
        );
    }),
  );
}

function filterEntries(entries: ReadonlyArray<CoreLicenseEntry>, query: string) {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);
  if (terms.length === 0) return entries;
  return entries.filter((entry) => terms.every((term) => entry.searchText.includes(term)));
}

export const OpenSourceLicensesSettings = Html.component({
  name: "OpenSourceLicensesSettings",
  props: SettingsSectionProps,
  model: OpenSourceLicensesModel,
  message: OpenSourceLicensesMessage,
  // Optional so a page renders English when mounted without App, as in its tests.
  reads: { i18n: I18n },
})
  .make({
    init: ($) =>
      $.set({ entries: null, error: null, query: "", searchOpen: false, openKey: null }).run(
        LoadLicenses.make({}),
      ),
    update: {
      SucceededLoadLicenses: ($, { entries }) => $.evolve({ entries, error: null }),
      FailedLoadLicenses: ($, { message }) => $.evolve({ error: message }),
      PressedRetry: ($) => $.evolve({ error: null }).run(LoadLicenses.make({})),
      PressedSearch: ($) => $.evolve({ searchOpen: true }),
      UpdatedQuery: ($, { value }) => $.evolve({ query: value }),
      PressedEscapeInSearch: ($) => $.evolve({ query: "", searchOpen: false }),
      BlurredSearch: ($) => ($.model.query.length === 0 ? $.evolve({ searchOpen: false }) : $),
      ToggledEntry: ($, { key }) =>
        $.evolve({ openKey: (openKey) => (openKey === key ? null : key) }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const entries = model.entries ?? [];
      const filtered = filterEntries(entries, model.query);
      const count =
        filtered.length === entries.length
          ? m(
              msg`${plural({ count: entries.length }, { one: part`${{ count: entries.length }} notices`, other: part`${{ count: entries.length }} notices` })}`,
            )
          : m(
              msg`${{ filtered: String(filtered.length) }} of ${{ total: String(entries.length) }}`,
            );
      const headerAction = model.entries
        ? h.div.class("flex items-center gap-1.5").children(
            h.p
              .class("whitespace-nowrap text-xs text-muted-foreground tabular-nums")
              .children(count),
            model.searchOpen
              ? Input(h, {
                  value: model.query,
                  onUpdate: (value) => OpenSourceLicensesMessage.UpdatedQuery({ value }),
                  size: "sm",
                  width: "w-36 sm:w-44",
                })
                  .attr("type", "search")
                  .attr("aria-label", m(msg("Search open-source licenses")))
                  .attr("placeholder", m(msg("Search licenses")))
                  .attr("autofocus", "")
                  .on("blur", OpenSourceLicensesMessage.BlurredSearch())
                  .on(
                    "keydown",
                    ({ key }) =>
                      key === "Escape"
                        ? OpenSourceLicensesMessage.PressedEscapeInSearch()
                        : undefined,
                    { preventDefault: true },
                  )
              : Tooltip.Trigger(h, {
                  key: "search-licenses",
                  label: m(msg("Search licenses")),
                  render: (trigger) =>
                    Button(h, {
                      element: trigger(h.button),
                      variant: "ghost-muted",
                      size: "icon-xs",
                      onPress: OpenSourceLicensesMessage.PressedSearch(),
                    })
                      .attr("aria-label", m(msg("Search open-source licenses")))
                      .children(Icons.search(h, 12)),
                }),
          )
        : null;
      return Settings.Page(h).children(
        Settings.Section(h, {
          id: "open-source-licenses",
          title: m(msg("Third-party notices")),
          headerAction,
          children: [
            model.entries
              ? filtered.length > 0
                ? h.div.class("text-sm").children(
                    filtered.map((entry) => {
                      const open = model.openKey === entry.key;
                      return Collapsible.Root(h, {
                        key: entry.key,
                        props: { open },
                        onEmit: Collapsible.events(h, {
                          onToggle: () =>
                            OpenSourceLicensesMessage.ToggledEntry({ key: entry.key }),
                        }),
                        view: (fold) =>
                          fold.root(h.article).children(
                            h.div.class("flex min-h-9 items-center hover:bg-accent/40").children(
                              fold
                                .trigger(
                                  h.button.class(
                                    "flex min-h-9 min-w-0 flex-1 items-center gap-2.5 px-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4",
                                  ),
                                )
                                .children(
                                  h.span
                                    .class(
                                      "inline-flex shrink-0 text-muted-foreground transition-transform",
                                      open ? "rotate-90" : "",
                                    )
                                    .children(Icons.chevronRight(h, 13)),
                                  h.span
                                    .class("flex min-w-0 flex-1 items-baseline gap-2")
                                    .children(
                                      h.span
                                        .class("truncate font-medium text-foreground")
                                        .children(entry.name),
                                      entry.version
                                        ? h.code
                                            .class("shrink-0 text-xs text-muted-foreground")
                                            .children(entry.version)
                                        : null,
                                    ),
                                  h.span
                                    .class(
                                      "max-w-[42%] shrink-0 truncate text-xs text-muted-foreground",
                                    )
                                    .children(`${entry.license} · ${entry.bundles}`),
                                ),
                              entry.sourceUrl
                                ? LinkButton(h, {
                                    href: entry.sourceUrl,
                                    variant: "ghost-muted",
                                    size: "icon-xs",
                                  })
                                    .attr(
                                      "aria-label",
                                      m(msg`View project source for ${{ name: entry.name }}`),
                                    )
                                    .attr("title", m(msg("Project source")))
                                    .class("me-3 sm:me-4")
                                    .children(Icons.externalLink(h, 12))
                                : null,
                            ),
                            fold
                              .panel(h.div.class("px-9 pt-1 pb-4 sm:px-10"))
                              ?.children(
                                h.pre
                                  .class(
                                    "max-w-[76ch] whitespace-pre-wrap break-words font-mono text-xs/5 text-foreground/80",
                                  )
                                  .children(entry.noticeText),
                              ) ?? null,
                          ),
                      });
                    }),
                  )
                : h.p
                    .class("px-3 py-8 text-center text-sm text-muted-foreground sm:px-4")
                    .children(m(msg("No licenses match that search.")))
              : model.error
                ? h.div.class("flex flex-col items-start gap-3 px-3 py-5 sm:px-4").children(
                    h.div
                      .class("flex flex-col gap-1")
                      .children(
                        h.h3
                          .class("text-sm font-medium text-foreground")
                          .children(m(msg("Open-source notices are unavailable"))),
                        h.p
                          .class("max-w-[70ch] text-xs text-muted-foreground")
                          .children(resolveCopy(m, model.error)),
                      ),
                    Button(h, {
                      variant: "outline",
                      size: "compact",
                      onPress: OpenSourceLicensesMessage.PressedRetry(),
                    }).children(m(msg("Try again"))),
                  )
                : h.div
                    .attr("role", "status")
                    .attr("aria-label", m(msg("Loading open-source notices…")))
                    .children(
                      [0, 1, 2, 3, 4, 5].map((index) =>
                        h.div
                          .key(String(index))
                          .attr("aria-hidden", "true")
                          .class("flex min-h-9 items-center gap-2.5 px-3 sm:px-4")
                          .children(
                            Skeleton(h).class("size-3 shrink-0"),
                            h.div
                              .class("min-w-0 flex-1")
                              .children(
                                Skeleton(h, { shape: "pill" }).class("h-3.5 w-40 max-w-full"),
                              ),
                            Skeleton(h, { shape: "pill" }).class("h-3 w-24"),
                          ),
                      ),
                    ),
          ],
        }),
      );
    },
  })
  .pipe(Component.provide(LoadLicenses.layer));
