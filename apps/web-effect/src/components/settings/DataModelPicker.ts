import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { PICKER_HIGHLIGHTED_FORCED_COLORS } from "../../ui/internal.ts";
import * as Html from "effect/ui/html/Html";
import { rankModelPickerSearch } from "@t3tools/client-runtime/model-search";
import {
  buildTraitsTriggerDisplay,
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ProviderOptionDescriptor } from "@t3tools/contracts/model";
import {
  compatibleProviderOptionSelections,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import { selectsPlanAgent, withoutPlanAgentOption } from "../composer/modelOptions.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { Check, Gauge, Search, Star } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { AppRoute } from "../../routes.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import { DataModelOption, DataProviderSetup } from "../../services/SettingsDataApi.ts";
import { Badge, InlineButton, Input, LucideIcon, Menu, Popover, Tooltip } from "../../ui/index.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";

// apps/web's settings model pickers: `ProviderModelPicker` (provider rail, search and model list)
// and `TraitsPicker` (gauge icon and the model's options), outline controls styled by
// SETTINGS_PICKER_TRIGGER_CLASSNAME. The composer's own picker is bound to its messages, so this
// is the settings version over the same option data and the same favorites.

const SETTINGS_PICKER_TRIGGER =
  "relative inline-flex h-7 min-w-0 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-(--control-radius) border border-input bg-background px-2 text-base font-normal text-foreground shadow-xs/5 outline-none hover:bg-accent/50 data-popup-open:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 sm:text-sm dark:bg-input/32 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='text-'])]:text-muted-foreground";

export const DataModelOptionValue = Schema.Struct({
  id: Schema.String,
  value: Schema.Union([Schema.String, Schema.Boolean]),
});
export type DataModelOptionValue = typeof DataModelOptionValue.Type;

const SEPARATOR = "::";

export const DataModelPickerProps = Schema.Struct({
  label: Schema.String,
  /** The model the trigger shows: the saved one, or the automatic default. */
  value: Schema.NullOr(Schema.Struct({ instanceId: ProviderInstanceId, model: Schema.String })),
  /** Replaces the model name, such as "None" for an unset fallback. */
  triggerLabel: Schema.optional(Schema.String),
  models: Schema.Array(DataModelOption),
  optionValues: Schema.Array(DataModelOptionValue),
  showOptions: Schema.Boolean,
  optionsLabel: Schema.String,
  /**
   * apps/web's `getModelDisabledReason`: models listed but not pickable here, such as a text
   * generator where a coding agent is required. The reason is the row's tooltip.
   */
  disabledModels: Schema.optional(
    Schema.Array(
      Schema.Struct({
        instanceId: ProviderInstanceId,
        model: Schema.String,
        reason: Schema.String,
      }),
    ),
  ),
  /**
   * apps/web's `onOpenProviderSetup`: providers that need installing or signing in get a tab and
   * a link to their settings. `textGeneration` offers only providers that generate text.
   */
  offerSetup: Schema.optional(Schema.Literals(["agents", "textGeneration"])),
});

const disabledReason = (
  disabled: ReadonlyArray<{
    readonly instanceId: string;
    readonly model: string;
    readonly reason: string;
  }>,
  row: DataModelOption,
) =>
  disabled.find((entry) => entry.instanceId === row.provider && entry.model === row.model)
    ?.reason ?? null;

const Favorite = Schema.Struct({ provider: ProviderInstanceId, model: Schema.String });
type Favorite = typeof Favorite.Type;

const FAVORITES = "favorites";

const sameModel = (a: Favorite, b: Favorite) => a.provider === b.provider && a.model === b.model;

const Message = UiSchema.TaggedEnum({
  RequestedOpenPicker: { picker: Schema.Literals(["model", "options"]) },
  RequestedClosePicker: {},
  PickedModel: { instanceId: ProviderInstanceId, model: Schema.String },
  PickedOptionChoice: { value: Schema.String },
  UpdatedQuery: { query: Schema.String },
  SelectedTab: { tab: Schema.String },
  MovedHighlight: { delta: Schema.Number },
  HoveredRow: { index: Schema.Number },
  ToggledFavorite: { provider: ProviderInstanceId, model: Schema.String },
  ToggledLegacy: { instanceId: Schema.String },
  ReceivedFavorites: { favorites: Schema.Array(Favorite) },
  ReceivedProviderSetups: { setups: Schema.Array(DataProviderSetup) },
  PressedProviderSetup: { environmentId: EnvironmentId, instanceId: ProviderInstanceId },
});

class SaveModelFavorites extends Command.Service<SaveModelFavorites>()(
  "settingsData/SaveModelFavorites",
  { args: { favorites: Schema.Array(Favorite) }, success: Component.Noop, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* Effect.serviceOption(SettingsCoreApi.SettingsCoreApi);
      return ({ favorites }) =>
        Option.match(api, {
          onNone: () => Effect.succeed(Component.noop),
          onSome: (core) =>
            core
              .updateClientSettings({
                favorites: favorites.map((fav) => ({ provider: fav.provider, model: fav.model })),
              })
              .pipe(Effect.as(Component.noop)),
        });
    }),
  );
}

/** apps/web's `/settings/providers?environmentId&instanceId`, read optionally as favorites are. */
class OpenProviderSettings extends Command.Service<OpenProviderSettings>()(
  "settingsData/OpenProviderSettings",
  {
    args: { environmentId: EnvironmentId, instanceId: ProviderInstanceId },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const router = yield* Effect.serviceOption(Router.Router);
      return ({ environmentId, instanceId }) =>
        Option.match(router, {
          onNone: () => Effect.succeed(Component.noop),
          onSome: (live) =>
            live
              .push(
                AppRoute.SettingsSection({
                  params: { section: "providers" },
                  search: { environmentId, instanceId },
                }),
              )
              .pipe(Effect.as(Component.noop)),
        });
    }),
  );
}

// Read optionally, so the picker fits a settings row's control slot, which takes no services;
// the app always provides SettingsCoreApi.
const favoriteModels = Stream.unwrap(
  Effect.map(
    Effect.serviceOption(SettingsCoreApi.SettingsCoreApi),
    Option.match({
      onNone: () => Stream.empty,
      onSome: (api) =>
        api.clientSettings.pipe(
          Stream.map((settings) =>
            settings.favorites.map((fav) => ({ provider: fav.provider, model: fav.model })),
          ),
          Stream.changesWith(
            (a, b) =>
              a.length === b.length &&
              a.every((fav, i) => b[i] !== undefined && sameModel(fav, b[i])),
          ),
        ),
    }),
  ),
);

const providerSetups = Stream.unwrap(
  Effect.map(
    Effect.serviceOption(SettingsDataApi.SettingsDataApi),
    Option.match({ onNone: () => Stream.empty, onSome: (api) => api.providerSetups }),
  ),
);

type Message = typeof Message.Type;
type H = Html.H<Message>;

interface RailProvider {
  readonly provider: string;
  readonly providerLabel: string;
  readonly driver?: string | undefined;
}

export const DataModelPickerEvents = UiSchema.TaggedEnum({
  PickedModel: { instanceId: ProviderInstanceId, model: Schema.String },
  ChangedOptions: { options: Schema.Array(DataModelOptionValue) },
});

/** The model's descriptors with the saved option values applied. */
export function modelDescriptors(
  option: DataModelOption | undefined,
  values: ReadonlyArray<DataModelOptionValue>,
): ReadonlyArray<ProviderOptionDescriptor> {
  if (!option || option.descriptors.length === 0) return [];
  // A saved plan agent stays visible, as apps/web's includePlanAgent for settings pickers.
  const descriptors = selectsPlanAgent(values)
    ? option.descriptors
    : withoutPlanAgentOption(option.descriptors);
  return getProviderOptionDescriptors({
    caps: { optionDescriptors: [...descriptors] },
    selections: values,
  });
}

function optionsLabel(descriptors: ReadonlyArray<ProviderOptionDescriptor>): string {
  const reasoning = descriptors.find(isReasoningSelect);
  return buildTraitsTriggerDisplay({
    descriptors,
    primarySelectDescriptorId: reasoning?.id ?? null,
    ultrathinkPromptControlled: false,
  }).label;
}

/** The rows the open model list shows, as apps/web's ModelPickerContent filters and sorts them. */
function modelRows(
  models: ReadonlyArray<DataModelOption>,
  query: string,
  tab: string,
  favorites: ReadonlyArray<Favorite>,
): ReadonlyArray<DataModelOption> {
  const isFavorite = (option: DataModelOption) =>
    favorites.some((fav) => fav.provider === option.provider && fav.model === option.model);
  if (query.trim().length > 0) {
    return rankModelPickerSearch(models, query, (option) => ({
      driverKind: option.driver ?? option.provider,
      providerDisplayName: option.providerLabel,
      name: option.modelLabel,
      slug: option.model,
      isFavorite: isFavorite(option),
    }));
  }
  if (tab === FAVORITES) return models.filter(isFavorite);
  const own = models.filter((option) => option.provider === tab);
  return [...own.filter(isFavorite), ...own.filter((option) => !isFavorite(option))];
}

/**
 * apps/web's legacy section: on a provider tab, older models that aren't favorites wait behind a
 * trailing "Show more" row, unless that provider is expanded.
 */
function visibleRows(
  rows: ReadonlyArray<DataModelOption>,
  options: {
    readonly searching: boolean;
    readonly tab: string;
    readonly favorites: ReadonlyArray<Favorite>;
    readonly expanded: ReadonlyArray<string>;
  },
): {
  readonly rows: ReadonlyArray<DataModelOption>;
  readonly legacy: { readonly expanded: boolean } | null;
} {
  if (options.searching || options.tab === FAVORITES) return { rows, legacy: null };
  const isLegacy = (row: DataModelOption) =>
    row.isLegacy === true &&
    !options.favorites.some((fav) => sameModel(fav, { provider: row.provider, model: row.model }));
  const legacy = rows.filter(isLegacy);
  if (legacy.length === 0) return { rows, legacy: null };
  const expanded = options.expanded.includes(options.tab);
  const current = rows.filter((row) => !isLegacy(row));
  return { rows: expanded ? [...current, ...legacy] : current, legacy: { expanded } };
}

// apps/web's ModelPickerContent sizing, in `--spacing` units: a row, the gap between rows, and the
// search box with the list padding. The popup fits the tallest tab, up to 86.5 units.
const ROW_UNITS = 8;
const ROW_SEPARATOR_UNITS = 0.5;
const LIST_CHROME_UNITS = 15.5;

function tallestTabUnits(
  models: ReadonlyArray<DataModelOption>,
  favorites: ReadonlyArray<Favorite>,
): number {
  const rowsByTab = new Map<string, number>();
  const addRow = (tab: string) => rowsByTab.set(tab, (rowsByTab.get(tab) ?? 0) + 1);
  const withLegacyRow = new Set<string>();
  for (const option of models) {
    const favorite = favorites.some((fav) => sameModel(fav, option));
    if (favorite) addRow(FAVORITES);
    if (option.isLegacy === true && !favorite) withLegacyRow.add(option.provider);
    else addRow(option.provider);
  }
  for (const tab of withLegacyRow) addRow(tab);
  const rows = Math.max(0, ...rowsByTab.values());
  return rows === 0 ? 0 : rows * ROW_UNITS + (rows - 1) * ROW_SEPARATOR_UNITS;
}

const ROW = `group relative mb-0.5 flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-sm outline-none hover:bg-foreground/[0.09] data-highlighted:bg-foreground/[0.09] ${PICKER_HIGHLIGHTED_FORCED_COLORS}`;

/** apps/web's ModelPickerSidebar: Favorites, a rule, then one tile per provider instance. */
const ProviderRail = (h: H, m: M, providers: ReadonlyArray<RailProvider>, selected: string) => {
  const entries = [
    { id: FAVORITES, label: m(msg("Favorites")), option: undefined },
    ...providers.map((option) => ({
      id: option.provider,
      label: option.providerLabel,
      option,
    })),
  ];
  const selectedIndex = entries.findIndex((entry) => entry.id === selected);
  return h.div
    .attr("role", "toolbar")
    .attr("aria-orientation", "vertical")
    .attr("aria-label", m(msg("Providers")))
    .class("w-11 shrink-0 overflow-y-auto bg-muted/30 [scrollbar-width:none]")
    .children(
      h.div.class("relative flex min-h-full flex-col gap-1 p-1").children(
        selectedIndex === -1
          ? null
          : h.div
              .class(
                "pointer-events-none absolute right-1 z-10 h-5 w-0.75 rounded-full bg-primary transition-[top] duration-200 ease-out",
              )
              // 36px tiles, 4px gaps, and the 5px rule under Favorites.
              .attr("style", `top:${4 + 8 + selectedIndex * 40 + (selectedIndex > 0 ? 5 : 0)}px`),
        entries.flatMap((entry, index) => {
          const tile = h.div.key(entry.id).children(
            Tooltip.Trigger(h, {
              key: `rail-${entry.id}`,
              label: entry.label,
              side: "left",
              sideOffset: 8,
              render: (trigger) =>
                trigger(
                  h.button
                    .attr("type", "button")
                    .attr("aria-label", entry.label)
                    .attr("aria-pressed", entry.id === selected ? "true" : "false")
                    .class(
                      "relative isolate flex aspect-square w-full cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-foreground/10 focus-visible:bg-foreground/10 focus-visible:outline-none",
                    )
                    // apps/web returns focus to the search after a tab press.
                    .on("mousedown", () => undefined, { preventDefault: "always" })
                    .on("click", Message.SelectedTab({ tab: entry.id }))
                    .children(
                      entry.option
                        ? ProviderIcon(h, {
                            driver: entry.option.driver ?? entry.option.provider,
                            displayName: entry.option.providerLabel,
                            size: 20,
                          })
                        : LucideIcon(h, Star, { size: 20 }).attr(
                            "class",
                            "pointer-events-none size-5 shrink-0 fill-current",
                          ),
                    ),
                ),
            }),
          );
          return index === 0
            ? [
                tile,
                h.div.key("rule").attr("aria-hidden", "true").class("border-b border-border/70"),
              ]
            : [tile];
        }),
      ),
    );
};

/** apps/web's ModelPickerContent without the composer's effort column and footer. */
const ModelListPopup = (
  h: H,
  popover: Popover.PopoverParts,
  options: {
    readonly m: M;
    readonly model: {
      readonly query: string;
      readonly tab: string;
      readonly highlight: number;
      readonly favorites: ReadonlyArray<Favorite>;
      readonly expandedLegacy: ReadonlyArray<string>;
    };
    readonly models: ReadonlyArray<DataModelOption>;
    readonly providers: ReadonlyArray<RailProvider>;
    readonly setups: ReadonlyArray<DataProviderSetup>;
    readonly current: { readonly instanceId: ProviderInstanceId; readonly model: string } | null;
    readonly disabled: ReadonlyArray<{
      readonly instanceId: string;
      readonly model: string;
      readonly reason: string;
    }>;
  },
) => {
  const { m, model } = options;
  const searching = model.query.trim().length > 0;
  const visible = visibleRows(modelRows(options.models, model.query, model.tab, model.favorites), {
    searching,
    tab: model.tab,
    favorites: model.favorites,
    expanded: model.expandedLegacy,
  });
  const rows = visible.rows;
  // The "Show more" row trails the list and takes the last highlight index.
  const rowCount = rows.length + (visible.legacy === null ? 0 : 1);
  const highlighted =
    rowCount === 0 || model.highlight < 0 ? -1 : Math.min(model.highlight, rowCount - 1);
  const toggleLegacy = Message.ToggledLegacy({ instanceId: model.tab });
  // A disabled model is listed but never picked, as apps/web's handleModelSelect refuses it.
  const pick = (row: DataModelOption) =>
    disabledReason(options.disabled, row) === null
      ? Message.PickedModel({ instanceId: row.provider, model: row.model })
      : undefined;
  // apps/web's providerSetupEntries: the open tab's provider, or with Favorites empty, every one.
  const setups = searching
    ? []
    : options.setups.filter((setup) =>
        model.tab === FAVORITES ? rows.length === 0 : setup.provider === model.tab,
      );
  const enterRow = rows[Math.max(highlighted, 0)];
  const enter =
    visible.legacy !== null && highlighted === rows.length
      ? toggleLegacy
      : enterRow
        ? pick(enterRow)
        : undefined;
  return Popover.Content(h, popover, {
    padding: "none",
    popupClass: "max-w-[calc(100vw-2rem)]",
    children: [
      h.div.class("flex max-h-(--available-height) min-h-0").children(
        h.div
          .class("relative flex max-h-86.5 w-screen max-w-90 flex-row overflow-hidden")
          // Searching keeps the height the tabs had, so results don't resize the popup.
          .attr(
            "style",
            `${searching ? "height" : "min-height"}: min(calc(var(--spacing) * ${tallestTabUnits(options.models, model.favorites) + LIST_CHROME_UNITS} + 1px), calc(var(--spacing) * 86.5))`,
          )
          .children(
            // apps/web drops the rail while a search ranks every provider's models.
            searching ? null : ProviderRail(h, m, options.providers, model.tab).key("rail"),
            h.div
              .key("list")
              .class(
                "flex min-h-0 flex-1 flex-col overflow-hidden bg-muted/40",
                searching ? "" : "border-l border-border/70",
              )
              .children(
                h.label.class("block min-w-0 shrink-0 cursor-text px-3 pt-2.5").children(
                  h.div
                    .class(
                      "relative -translate-y-px border-b border-border/70 pb-1.5 transition-colors focus-within:border-ring",
                    )
                    .children(
                      LucideIcon(h, Search, { size: 16 }).attr(
                        "class",
                        "pointer-events-none absolute top-1.5 left-0 size-4 shrink-0 text-muted-foreground/55",
                      ),
                      Input(h, {
                        value: model.query,
                        size: "sm",
                        appearance: "bare",
                        onUpdate: (query) => Message.UpdatedQuery({ query }),
                      })
                        .attr("type", "text")
                        .attr("role", "combobox")
                        .attr("aria-expanded", "true")
                        .attr("placeholder", m(msg("Search models...")))
                        .attr("aria-label", m(msg("Search models")))
                        .attr("autofocus", "")
                        .on(
                          "keydown",
                          ({ key }) =>
                            key === "ArrowDown" || key === "ArrowUp"
                              ? Message.MovedHighlight({ delta: key === "ArrowDown" ? 1 : -1 })
                              : key === "Enter" && enter !== undefined
                                ? enter
                                : // Handled here: an enclosing dialog's Escape would close it too.
                                  key === "Escape"
                                  ? Message.RequestedClosePicker()
                                  : undefined,
                          { preventDefault: true },
                        ),
                    ),
                ),
                h.div
                  .attr("role", "listbox")
                  .attr("aria-label", m(msg("Models")))
                  .class(
                    "min-h-0 flex-1 overflow-y-auto overscroll-y-contain py-1.5 pr-1.5 pl-3 [scrollbar-gutter:stable]",
                  )
                  .children(
                    rows.length === 0 && setups.length > 0
                      ? null
                      : rows.length === 0
                        ? h.div
                            .class("px-2 py-1.5 text-sm text-muted-foreground")
                            .children(
                              model.tab === FAVORITES && !searching
                                ? m(msg("No favorites yet"))
                                : m(msg("No models found")),
                            )
                        : rows.map((row, index) => {
                            const key = `${row.provider}${SEPARATOR}${row.model}`;
                            const selected =
                              options.current?.instanceId === row.provider &&
                              options.current.model === row.model;
                            const favorite = model.favorites.some((fav) =>
                              sameModel(fav, { provider: row.provider, model: row.model }),
                            );
                            const reason = disabledReason(options.disabled, row);
                            return (
                              h.div
                                .key(key)
                                .attr("data-highlighted", index === highlighted ? "" : undefined)
                                .attr("data-disabled", reason === null ? undefined : "")
                                // apps/web's tooltip on a disabled row says why it can't be picked.
                                .attr("title", reason ?? undefined)
                                .class(ROW, reason === null ? "" : "cursor-not-allowed opacity-64")
                                .on("pointerenter", Message.HoveredRow({ index }))
                                .children(
                                  // The star sits beside the option, so starring never picks.
                                  h.div
                                    .attr("role", "option")
                                    .attr("aria-selected", selected ? "true" : "false")
                                    .attr("aria-label", `${row.modelLabel}, ${row.providerLabel}`)
                                    .attr("aria-disabled", reason === null ? undefined : "true")
                                    .attr("aria-description", reason ?? undefined)
                                    .class("flex min-w-0 flex-1 items-center gap-2 self-stretch")
                                    .on("click", () => pick(row))
                                    .children(
                                      ProviderIcon(h, {
                                        driver: row.driver ?? row.provider,
                                        displayName: row.providerLabel,
                                        size: 16,
                                      }),
                                      h.div
                                        .class("flex min-w-0 flex-1 items-center gap-2 text-left")
                                        .children(
                                          h.div
                                            .class(
                                              "min-w-0 truncate text-sm font-normal leading-snug",
                                            )
                                            .children(row.modelLabel),
                                          selected
                                            ? LucideIcon(h, Check, { size: 14 }).attr(
                                                "class",
                                                "pointer-events-none size-3.5 shrink-0 text-muted-foreground",
                                              )
                                            : null,
                                        ),
                                    ),
                                  h.button
                                    .attr("type", "button")
                                    .attr(
                                      "aria-label",
                                      favorite
                                        ? m(msg("Remove from favorites"))
                                        : m(msg("Add to favorites")),
                                    )
                                    .attr("aria-pressed", favorite ? "true" : "false")
                                    .class(
                                      "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-(--control-radius) text-muted-foreground hover:bg-accent hover:text-foreground",
                                      favorite
                                        ? ""
                                        : "opacity-0 group-hover:opacity-100 group-data-highlighted:opacity-100 focus-visible:opacity-100",
                                    )
                                    .on(
                                      "click",
                                      Message.ToggledFavorite({
                                        provider: row.provider,
                                        model: row.model,
                                      }),
                                    )
                                    .children(
                                      LucideIcon(h, Star, { size: 12 }).attr(
                                        "class",
                                        favorite
                                          ? "pointer-events-none size-3 fill-current"
                                          : "pointer-events-none size-3",
                                      ),
                                    ),
                                )
                            );
                          }),
                    visible.legacy === null
                      ? null
                      : h.div
                          .key("legacy-toggle")
                          .attr("role", "option")
                          .attr("aria-selected", "false")
                          .attr("aria-expanded", visible.legacy.expanded ? "true" : "false")
                          .attr("data-highlighted", highlighted === rows.length ? "" : undefined)
                          .class(ROW)
                          .on("pointerenter", Message.HoveredRow({ index: rows.length }))
                          // Keeps focus in the search field, as apps/web's row does.
                          .on("mousedown", () => undefined, { preventDefault: "always" })
                          .on("click", toggleLegacy)
                          .children(
                            h.span
                              .class(
                                "text-sm leading-snug text-muted-foreground group-hover:text-foreground group-data-highlighted:text-foreground",
                              )
                              .children(
                                visible.legacy.expanded
                                  ? m(
                                      msg({
                                        context: "collapses the list of older models",
                                      })`Show less`,
                                    )
                                  : m(
                                      msg({
                                        context: "expands the list of older models",
                                      })`Show more`,
                                    ),
                              ),
                          ),
                  ),
                setups.length > 0 &&
                  h.div
                    .key("setup")
                    .class("max-h-44 shrink-0 overflow-y-auto border-t border-border/70 p-2")
                    .children(
                      setups.map((setup) =>
                        h.div
                          .key(setup.provider)
                          .class("px-1 py-1.5 text-xs leading-snug")
                          .children(
                            h.p
                              .class("line-clamp-3 text-muted-foreground")
                              .children(m(setup.statusMessage)),
                            InlineButton(h, {
                              onPress: Message.PressedProviderSetup({
                                environmentId: setup.environmentId,
                                instanceId: setup.provider,
                              }),
                            })
                              .class("mt-1")
                              .children(
                                setups.length > 1
                                  ? m(msg`Set up ${{ provider: setup.providerLabel }}`)
                                  : m(msg("Open provider setup")),
                              ),
                          ),
                      ),
                    ),
              ),
          ),
      ),
    ],
  });
};

export const DataModelPicker = Html.component({
  name: "DataModelPicker",
  props: DataModelPickerProps,
  model: Schema.Struct({
    open: Schema.NullOr(Schema.Literals(["model", "options"])),
    query: Schema.String,
    /** The rail's tab: "favorites" or a provider instance. */
    tab: Schema.String,
    highlight: Schema.Number,
    favorites: Schema.Array(Favorite),
    setups: Schema.Array(DataProviderSetup),
    /** Provider tabs whose older models are shown. */
    expandedLegacy: Schema.Array(Schema.String),
  }),
  message: Message,
  events: DataModelPickerEvents,
  // Optional: it is a settings row's control, a slot typed without requirements, and a required owner read is one.
  reads: { i18n: { provider: I18n, optional: true } },
  restore: (model) => ({ ...model, open: null, query: "", highlight: -1 }),
})
  .make({
    init: () => ({
      open: null,
      query: "",
      tab: "",
      highlight: -1,
      favorites: [],
      setups: [],
      expandedLegacy: [],
    }),
    update: {
      RequestedOpenPicker: ($, { picker }) => {
        if (picker === "options") return $.evolve({ open: picker });
        const current = $.props.value;
        // apps/web opens on Favorites when one is pickable, else on the current provider.
        const pickable = $.model.favorites.some((fav) =>
          $.props.models.some((option) =>
            sameModel(fav, { provider: option.provider, model: option.model }),
          ),
        );
        const tab = pickable
          ? FAVORITES
          : (current?.instanceId ?? $.props.models[0]?.provider ?? FAVORITES);
        // The current model opens its provider's older models when it is one of them.
        const active = $.props.models.find(
          (option) => option.provider === current?.instanceId && option.model === current?.model,
        );
        const legacyActive =
          active?.isLegacy === true &&
          !$.model.favorites.some((fav) =>
            sameModel(fav, { provider: active.provider, model: active.model }),
          );
        const expandedLegacy = legacyActive && active ? [active.provider] : [];
        // apps/web's combobox opens with the current model highlighted.
        const highlight = visibleRows(modelRows($.props.models, "", tab, $.model.favorites), {
          searching: false,
          tab,
          favorites: $.model.favorites,
          expanded: expandedLegacy,
        }).rows.findIndex(
          (row) => row.provider === current?.instanceId && row.model === current?.model,
        );
        return $.evolve({ open: picker, tab, query: "", highlight, expandedLegacy });
      },
      RequestedClosePicker: ($) => $.evolve({ open: null, query: "", highlight: -1 }),
      PickedModel: ($, { instanceId, model }) =>
        $.evolve({ open: null, query: "", highlight: -1 }).emit(
          DataModelPickerEvents.PickedModel({ instanceId, model }),
        ),
      PickedOptionChoice: ($, { value }) => {
        const index = value.indexOf(SEPARATOR);
        if (index === -1) return $.model;
        const id = value.slice(0, index);
        const choice = value.slice(index + SEPARATOR.length);
        const active = $.props.models.find(
          (option) =>
            option.provider === $.props.value?.instanceId && option.model === $.props.value?.model,
        );
        const descriptor = modelDescriptors(active, $.props.optionValues).find(
          (entry) => entry.id === id,
        );
        const next: string | boolean = descriptor?.type === "boolean" ? choice === "on" : choice;
        const picked = { id, value: next };
        // apps/web's replaceDescriptorCurrentValue: options the model cannot run with the pick move.
        return $.emit(
          DataModelPickerEvents.ChangedOptions({
            options: compatibleProviderOptionSelections(
              active?.descriptors ?? [],
              [...$.props.optionValues.filter((entry) => entry.id !== id), picked] as never,
              [picked] as never,
            ),
          }),
        );
      },
      UpdatedQuery: ($, { query }) => $.evolve({ query, highlight: query.trim() ? 0 : -1 }),
      SelectedTab: ($, { tab }) => $.evolve({ tab, query: "", highlight: -1 }),
      MovedHighlight: ($, { delta }) =>
        $.evolve({ highlight: (index) => Math.max(0, index + delta) }),
      HoveredRow: ($, { index }) =>
        index === $.model.highlight ? $.model : $.evolve({ highlight: index }),
      ToggledFavorite: ($, { provider, model }) => {
        const entry = { provider, model };
        const favorites = $.model.favorites.some((fav) => sameModel(fav, entry))
          ? $.model.favorites.filter((fav) => !sameModel(fav, entry))
          : [...$.model.favorites, entry];
        return $.evolve({ favorites }).run(SaveModelFavorites.make({ favorites }));
      },
      ToggledLegacy: ($, { instanceId }) =>
        $.evolve({
          expandedLegacy: (expanded) =>
            expanded.includes(instanceId)
              ? expanded.filter((id) => id !== instanceId)
              : [...expanded, instanceId],
        }),
      ReceivedFavorites: ($, { favorites }) => $.evolve({ favorites }),
      ReceivedProviderSetups: ($, { setups }) => $.evolve({ setups }),
      PressedProviderSetup: ($, { environmentId, instanceId }) =>
        $.evolve({ open: null, query: "", highlight: -1 }).run(
          OpenProviderSettings.make({ environmentId, instanceId }),
        ),
    },
    subscriptions: ({ props }) => [
      Subscription.make(
        "model-favorites",
        favoriteModels.pipe(Stream.map((favorites) => Message.ReceivedFavorites({ favorites }))),
      ),
      props.offerSetup !== undefined &&
        Subscription.make(
          "provider-setups",
          providerSetups.pipe(Stream.map((setups) => Message.ReceivedProviderSetups({ setups }))),
        ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n?.locale);
      const props = h.props;
      const current = props.value;
      const active = current
        ? props.models.find(
            (option) => option.provider === current.instanceId && option.model === current.model,
          )
        : undefined;
      const setups =
        props.offerSetup === undefined
          ? []
          : model.setups.filter(
              (setup) => props.offerSetup === "agents" || setup.supportsTextGeneration,
            );
      const modelProviders: ReadonlyArray<RailProvider> = props.models.filter(
        (option, index) =>
          props.models.findIndex((other) => other.provider === option.provider) === index,
      );
      const providers = [
        ...modelProviders,
        ...setups.filter(
          (setup) => !modelProviders.some((option) => option.provider === setup.provider),
        ),
      ];
      const descriptors = modelDescriptors(active, props.optionValues);

      const modelPicker = Popover.Root(h, {
        key: "model",
        props: { open: model.open === "model", side: "bottom", align: "start" },
        onEmit: Popover.events(h, {
          onOpen: () => Message.RequestedOpenPicker({ picker: "model" }),
          onClose: () => Message.RequestedClosePicker(),
        }),
        view: (popover) =>
          h.span.class("inline-flex min-w-0").children(
            popover
              .trigger({ element: h.button.attr("type", "button") })
              // apps/web: screen readers hear the setting, then the model it is set to.
              .attr(
                "aria-label",
                settingAndChoice(m, props.label, props.triggerLabel ?? active?.modelLabel),
              )
              .class(SETTINGS_PICKER_TRIGGER, "justify-between sm:max-w-56")
              .children(
                h.span.class("flex min-w-0 flex-1 items-center gap-1.5").children(
                  active?.driver && props.triggerLabel === undefined
                    ? ProviderIcon(h, {
                        driver: active.driver,
                        displayName: active.providerLabel,
                        size: 16,
                      })
                    : null,
                  h.span
                    .class("min-w-0 truncate")
                    .children(
                      props.triggerLabel ??
                        active?.shortLabel ??
                        active?.modelLabel ??
                        current?.model ??
                        "",
                    ),
                ),
              ),
            // A closed picker skips its list, so the page never ranks models it doesn't show.
            popover.portal(h.div) !== undefined &&
              ModelListPopup(h, popover, {
                m,
                model,
                models: props.models,
                providers,
                setups,
                current,
                disabled: props.disabledModels ?? [],
              }),
          ),
      });

      const selects = descriptors.filter(
        (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> =>
          descriptor.type === "select",
      );
      const booleans = descriptors.filter((descriptor) => descriptor.type === "boolean");
      const optionsMenu =
        props.showOptions && descriptors.length > 0
          ? Menu.Root(h, {
              key: "options",
              props: {
                open: model.open === "options",
                align: "start",
                items: [
                  ...selects.flatMap((descriptor) =>
                    selectableProviderOptionChoices(descriptor).map((option) => ({
                      value: `${descriptor.id}${SEPARATOR}${option.id}`,
                      label: option.label,
                      checked:
                        option.id ===
                        (descriptor.currentValue ??
                          descriptor.options.find((choice) => choice.isDefault)?.id),
                    })),
                  ),
                  ...booleans.flatMap((descriptor) =>
                    ["on", "off"].map((value) => ({
                      value: `${descriptor.id}${SEPARATOR}${value}`,
                      label: `${descriptor.label} ${value}`,
                      checked: value === (descriptor.currentValue === true ? "on" : "off"),
                    })),
                  ),
                ],
              },
              onEmit: Menu.events(h, {
                onOpen: () => Message.RequestedOpenPicker({ picker: "options" }),
                onClose: () => Message.RequestedClosePicker(),
                onPick: (value) => Message.PickedOptionChoice({ value }),
              }),
              view: (menu) =>
                h.span.class("inline-flex min-w-0").children(
                  menu
                    .trigger({ element: h.button.attr("type", "button") })
                    // apps/web names it after the choices it shows, such as "Medium Fast · Standard".
                    .attr("aria-label", optionsLabel(descriptors))
                    .class(SETTINGS_PICKER_TRIGGER, "justify-start overflow-hidden sm:max-w-48")
                    .children(
                      h.span
                        .class("flex w-full min-w-0 items-center gap-1.5")
                        .children(
                          LucideIcon(h, Gauge, { size: 16 }),
                          h.span.class("min-w-0 truncate").children(optionsLabel(descriptors)),
                        ),
                    ),
                  Menu.Popup(h, menu)
                    .attr("aria-label", props.optionsLabel)
                    .children(
                      selects.map((descriptor, index) =>
                        h.div.key(descriptor.id).children(
                          index > 0 ? Menu.Separator(h, menu) : null,
                          menu.group({ element: h.div, group: descriptor.id }).children(
                            Menu.GroupLabel(h, menu, { group: descriptor.id })
                              .class("pt-1.5 pb-1")
                              .children(descriptor.label),
                            menu.radioGroup(h.div).children(
                              selectableProviderOptionChoices(descriptor).map((option) =>
                                Menu.RadioItem(h, menu, {
                                  value: `${descriptor.id}${SEPARATOR}${option.id}`,
                                  closeOnClick: true,
                                })
                                  .key(option.id)
                                  .children(
                                    h.span.class("flex w-full min-w-0 flex-col").children(
                                      h.span.class("flex min-w-0 items-center gap-1").children(
                                        h.span.class("min-w-0 truncate").children(option.label),
                                        option.isDefault
                                          ? Badge(h, { size: "sm" }).children(
                                              m(
                                                msg({
                                                  context: "the default option in a list",
                                                })`Default`,
                                              ),
                                            )
                                          : null,
                                      ),
                                      option.description
                                        ? h.span
                                            .class(
                                              "max-w-56 text-pretty text-xs text-muted-foreground/80",
                                            )
                                            .children(option.description)
                                        : null,
                                    ),
                                  ),
                              ),
                            ),
                          ),
                        ),
                      ),
                      booleans.map((descriptor, index) =>
                        h.div.key(descriptor.id).children(
                          index > 0 || selects.length > 0 ? Menu.Separator(h, menu) : null,
                          menu.group({ element: h.div, group: descriptor.id }).children(
                            Menu.GroupLabel(h, menu, { group: descriptor.id }).children(
                              descriptor.label,
                            ),
                            menu.radioGroup(h.div).children(
                              (["on", "off"] as const).map((value) =>
                                Menu.RadioItem(h, menu, {
                                  value: `${descriptor.id}${SEPARATOR}${value}`,
                                  closeOnClick: true,
                                })
                                  .key(value)
                                  .children(
                                    value === "on"
                                      ? m(msg({ context: "toggle state" })`On`)
                                      : m(msg({ context: "toggle state" })`Off`),
                                  ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                ),
            })
          : null;

      return h.div
        .class("flex min-w-0 flex-wrap items-center justify-end gap-1.5")
        .children(modelPicker, optionsMenu);
    },
  })
  .pipe(Component.provide(Layer.merge(SaveModelFavorites.layer, OpenProviderSettings.layer)));

/** apps/web's settingLabel trigger name: "Default model: GPT-5.4", or the setting alone. */
const settingAndChoice = (m: M, label: string, chosen: string | undefined) =>
  chosen === undefined || chosen === "" ? label : m(msg`${{ label }}: ${{ value: chosen }}`);
