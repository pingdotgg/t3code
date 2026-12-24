import type * as Html from "effect/ui/html/Html";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";
import { ChevronDown, Plus, RotateCcw, X } from "lucide";

import { Button, Dialog, Input, Label, LucideIcon, Menu, Table, Tooltip } from "../../ui/index.ts";
import { interleave, part } from "../workflows/workflowUi.ts";
import { ALL_ENVIRONMENTS } from "./UsageFilters.ts";
import { UsageMessage, type PriceDialog, type PriceTarget } from "../../domain/usage/usageModel.ts";
import {
  USAGE_PRICE_FIELDS,
  usagePriceRowErrors,
  type UsagePriceRow,
} from "../../domain/usage/usagePrices.ts";

type H = Html.H<UsageMessage>;

const priceInput = (
  h: H,
  row: UsagePriceRow,
  field: "model" | "alias" | (typeof USAGE_PRICE_FIELDS)[number]["key"],
  options: { readonly disabled: boolean; readonly invalid?: boolean },
) =>
  Input(h, {
    value: row[field],
    size: "compact",
    disabled: options.disabled,
    invalid: options.invalid,
    onUpdate: (value) => UsageMessage.UpdatedPriceField({ id: row.id, field, value }),
  })
    .attr("autocomplete", "off")
    .attr("spellcheck", "false");

/** apps/web's "Apply to" menu: every environment, or the ones ticked. */
const ApplyToMenu = (h: H, m: M, dialog: PriceDialog, selection: string, disabled: boolean) =>
  Menu.Root(h, {
    key: "apply-to",
    props: {
      open: dialog.applyMenuOpen,
      align: "start",
      items: [
        {
          value: ALL_ENVIRONMENTS,
          label: m(msg("All environments")),
          checked: dialog.selectedIds === null,
        },
        ...dialog.targets.map((target) => ({
          value: target.environmentId,
          label: target.label,
          checked: dialog.selectedIds === null || dialog.selectedIds.includes(target.environmentId),
        })),
      ],
    },
    onEmit: Menu.events(h, {
      onOpen: () => UsageMessage.RequestedOpenApplyMenu(),
      onClose: () => UsageMessage.RequestedCloseApplyMenu(),
      onPick: (value) => UsageMessage.PickedApplyTo({ value }),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, {
          variant: "outline",
          size: "sm",
          disabled,
          element: menu.trigger({ element: h.button }),
        })
          .attr("aria-label", `${m(msg("Apply to"))} ${selection}`)
          .class("min-w-0")
          .children(
            h.span.class("truncate").children(selection),
            LucideIcon(h, ChevronDown, { size: 14 }).attr("class", "size-3.5 shrink-0"),
          ),
        Menu.Popup(h, menu).children(
          Menu.CheckboxItem(h, menu, { value: ALL_ENVIRONMENTS, closeOnClick: false }).children(
            m(msg("All environments")),
          ),
          Menu.Separator(h, menu),
          dialog.targets.map((target) =>
            Menu.CheckboxItem(h, menu, { value: target.environmentId, closeOnClick: false })
              .key(target.environmentId)
              .children(
                h.span
                  .class("flex min-w-0 items-center gap-3")
                  .children(
                    h.span.class("min-w-0 flex-1 truncate").children(target.label),
                    target.unavailable === null
                      ? null
                      : h.span.class("text-xs text-muted-foreground").children(target.unavailable),
                  ),
              ),
          ),
        ),
      ),
  });

/**
 * apps/web's UsagePriceOverrides: saved custom models are rows by their ID, new rows take an ID,
 * and a mapped model shows what it counts as instead of rates. With several environments
 * selected, a cell they disagree on shows "Mixed" and keeps each one's value until edited.
 */
export const UsagePriceDialog = (
  h: H,
  options: {
    readonly m: M;
    readonly locale: string;
    readonly dialog: PriceDialog;
    /** The environments "Apply to" picked. */
    readonly selected: ReadonlyArray<PriceTarget>;
    readonly changed: boolean;
    /** Typed rows tie the dialog to its environments; a row naming only a model does not. */
    readonly destinationLocked: boolean;
    readonly saving: boolean;
    /** Models the selected environments' usage names, for the model ID suggestions. */
    readonly usageModels: ReadonlyArray<string>;
  },
) => {
  const { m, dialog, saving, selected } = options;
  const failed = dialog.results.filter((result) => result.status === "failed");
  const locked = saving || failed.length > 0;
  const { errors, waiting, incomplete } = usagePriceRowErrors(
    dialog.rows,
    selected,
    m,
    options.locale,
  );
  const customModels = dialog.rows.flatMap((row) => (row.original === null ? [] : [row.original]));
  const models = [...new Set([...customModels, ...options.usageModels])].toSorted();
  const destination =
    selected.length === 1
      ? selected[0]!.label
      : m(
          msg`${plural({ count: selected.length }, { one: gtPart`${{ count: selected.length }} environments`, other: gtPart`${{ count: selected.length }} environments` })}`,
        );
  const selection = dialog.selectedIds === null ? m(msg("All environments")) : destination;
  return Dialog.Root(h, {
    key: "prices",
    props: { open: true },
    onEmit: Dialog.events(h, {
      onClose: () => (saving ? undefined : UsageMessage.RequestedClosePriceDialog()),
    }),
    view: (parts) =>
      Dialog.Content(h, parts, {
        size: "4xl",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, parts).children(m(msg("Custom model prices"))),
            Dialog.Description(h, parts).children(
              m(
                msg(
                  "Prices and mappings apply to all past and future usage on the environments you select.",
                ),
              ),
            ),
          ),
          Dialog.Panel(h).children(
            h.div.class("flex flex-wrap items-center justify-between gap-2").children(
              h.div.class("flex min-w-0 items-center gap-2").children(
                Label(h)
                  .class("shrink-0")
                  .children(m(msg("Apply to"))),
                ApplyToMenu(h, m, dialog, selection, saving || options.destinationLocked),
              ),
              h.span
                .class("text-xs text-muted-foreground")
                .children(m(msg("USD / million tokens"))),
            ),
            selected.length === 0
              ? h.p
                  .class("text-sm text-muted-foreground")
                  .children(
                    dialog.targets.length === 0
                      ? m(msg("Connect an environment to set model prices."))
                      : m(msg("Select an environment to see and change its model prices.")),
                  )
              : null,
            selected.length === 0
              ? null
              : h.div.class("min-w-0 overflow-hidden rounded-lg border border-border").children(
                  Table.Root(h)
                    .attr("aria-label", m(msg("Custom model prices")))
                    .class("min-w-180 table-fixed")
                    .children(
                      h.colgroup.children(
                        h.col.class("w-[22%]"),
                        h.col.class("w-[18%]"),
                        USAGE_PRICE_FIELDS.map((field) => h.col.key(field.key)),
                        h.col.class("w-10"),
                      ),
                      Table.Header(h).children(
                        Table.Row(h).children(
                          Table.Head(h).children(m(msg("Model ID"))),
                          Table.Head(h).children(m(msg("Map to"))),
                          USAGE_PRICE_FIELDS.map((field) =>
                            Table.Head(h).key(field.key).children(m(field.label)),
                          ),
                          Table.Head(h).children(
                            Button(h, {
                              variant: "ghost",
                              size: "icon-xs",
                              disabled: locked,
                              onPress: UsageMessage.PressedAddPriceRow(),
                            })
                              .attr("aria-label", m(msg("Add model price")))
                              .children(LucideIcon(h, Plus)),
                          ),
                        ),
                      ),
                      Table.Body(h).children(
                        dialog.rows.length === 0
                          ? Table.Row(h).children(
                              Table.Cell(h, { wrap: true })
                                .attr("colspan", "7")
                                .class("text-center")
                                .children(
                                  h.p
                                    .class("py-6 text-muted-foreground")
                                    .children(
                                      selected.some((target) => target.prices === null)
                                        ? m(msg("Some environment prices are unavailable."))
                                        : m(
                                            msg(
                                              "No custom prices or mappings. Add a row to set one.",
                                            ),
                                          ),
                                    ),
                                ),
                            )
                          : dialog.rows.map((row) =>
                              PriceRow(
                                h,
                                m,
                                row,
                                locked,
                                // A missing price waits until focus leaves the row, so Input →
                                // Output is not flagged.
                                waiting.has(row.id) ||
                                  (incomplete.has(row.id) && dialog.editingRowId === row.id)
                                  ? undefined
                                  : errors.get(row.id),
                              ),
                            ),
                      ),
                    ),
                ),
            selected.length === 0
              ? null
              : [
                  h.datalist
                    .key("usage-price-models")
                    .attr("id", "usage-price-models")
                    .children(
                      models
                        .filter((model) => !customModels.includes(model))
                        .map((model) => h.option.key(model).attr("value", model)),
                    ),
                  h.datalist
                    .key("usage-alias-models")
                    .attr("id", "usage-alias-models")
                    .children(
                      models
                        .filter((model) =>
                          selected.every((target) => !Object.hasOwn(target.aliases, model)),
                        )
                        .map((model) => h.option.key(model).attr("value", model)),
                    ),
                ],
            selected.length === 0
              ? null
              : h.p
                  .class("text-xs text-muted-foreground")
                  .children(
                    m(
                      msg(
                        "Blank cache rates use the input price. Enter 0 for free tokens. A mapped model’s usage counts as the model it maps to.",
                      ),
                    ),
                    selected.length > 1
                      ? ` ${m(msg("Mixed cells keep each environment’s rate until you edit them."))}`
                      : "",
                  ),
            dialog.error === null
              ? null
              : h.p.attr("role", "alert").class("text-xs text-destructive").children(dialog.error),
            dialog.results.length > 0
              ? h.div
                  .attr("role", "status")
                  .class("grid gap-1 text-xs")
                  .children(
                    dialog.results.map((result) =>
                      h.div
                        .key(result.environmentId)
                        .class("flex justify-between gap-3")
                        .children(
                          h.span.class("truncate text-muted-foreground").children(result.label),
                          h.span
                            .class(
                              result.status === "failed"
                                ? "text-right text-destructive"
                                : "text-muted-foreground",
                            )
                            .children(
                              result.status === "failed"
                                ? m(msg`Not saved · ${{ error: result.error ?? "" }}`)
                                : result.status === "saved"
                                  ? m(msg("Saved"))
                                  : m(msg("Saving…")),
                            ),
                        ),
                    ),
                  )
              : null,
          ),
          Dialog.Footer(h, { variant: "bare", justify: "between" })
            .class("items-center")
            .children(
              h.span
                .class("text-xs text-muted-foreground")
                .children(options.changed ? m(msg`Changes apply to ${{ destination }}`) : ""),
              h.div.class("flex w-full flex-wrap justify-end gap-2 sm:w-auto").children(
                options.changed
                  ? Button(h, {
                      variant: "ghost",
                      disabled: saving,
                      onPress: UsageMessage.PressedDiscardPriceChanges(),
                    }).children(
                      failed.length > 0
                        ? m(msg("Discard pending changes"))
                        : m(msg("Discard changes")),
                    )
                  : null,
                Button(h, {
                  disabled:
                    saving ||
                    (!options.changed && failed.length === 0) ||
                    (failed.length === 0 && (errors.size > 0 || selected.length === 0)),
                  onPress: UsageMessage.SubmittedPrices(),
                }).children(
                  saving
                    ? m(msg("Saving…"))
                    : failed.length > 0
                      ? m(msg("Retry failed saves"))
                      : m(msg("Save changes")),
                ),
              ),
            ),
        ],
      }),
  });
};

const PriceRow = (h: H, m: M, row: UsagePriceRow, saving: boolean, error: string | undefined) => {
  const isNew = row.original === null;
  const modelName = row.model || m(msg("new model"));
  const alias = row.alias.trim();
  return Table.Row(h)
    .key(row.id)
    .on("focusin", () => UsageMessage.FocusedPriceRow({ id: row.id }))
    .on("focusout", () => UsageMessage.LeftPriceRow({ id: row.id }))
    .children(
      Table.Cell(h, { wrap: true }).children(
        isNew
          ? priceInput(h, row, "model", { disabled: saving, invalid: error !== undefined })
              .attr("aria-label", m(msg("New model ID")))
              .attr("placeholder", m(msg("Model ID")))
              .attr("list", "usage-price-models")
          : h.span
              .class("block break-all", row.removed ? "text-muted-foreground line-through" : "")
              .children(row.model),
        error === undefined
          ? null
          : h.p.attr("role", "alert").class("mt-1 text-xs text-destructive").children(error),
      ),
      row.removed
        ? Table.Cell(h)
            .attr("colspan", "5")
            .children(
              h.span
                .class("text-muted-foreground")
                .children(m(msg("Automatic pricing after saving"))),
            )
        : Table.Cell(h)
            .key("alias")
            .children(
              priceInput(h, row, "alias", { disabled: saving })
                .attr("aria-label", m(msg`Map ${{ model: modelName }} to model`))
                .attr("list", "usage-alias-models")
                .attr(
                  "placeholder",
                  isNew
                    ? m(msg("Optional"))
                    : row.mixed.includes("alias")
                      ? m(msg("Mixed"))
                      : m(msg("None")),
                ),
            ),
      row.removed
        ? null
        : alias !== ""
          ? [
              Table.Cell(h, { wrap: true })
                .key("counted")
                .attr("colspan", "4")
                .children(
                  h.span.class("break-all text-muted-foreground").children(
                    interleave(m(msg`Counted as ${{ alias: part("alias") }}`), {
                      alias,
                    }),
                  ),
                ),
            ]
          : USAGE_PRICE_FIELDS.map((field) =>
              Table.Cell(h)
                .key(field.key)
                .children(
                  priceInput(h, row, field.key, { disabled: saving })
                    .attr(
                      "aria-label",
                      m(msg`${{ field: m(field.label) }} price for ${{ model: modelName }}`),
                    )
                    .attr("inputmode", "decimal")
                    .attr(
                      "placeholder",
                      row.mixed.includes(field.key)
                        ? m(msg("Mixed"))
                        : field.optional
                          ? m(msg("Input rate"))
                          : isNew || row.inputCostPerMillionTokens !== ""
                            ? "0.00"
                            : m(msg("Automatic")),
                    )
                    .class("font-mono tabular-nums"),
                ),
            ),
      Table.Cell(h).children(
        Tooltip.Trigger(h, {
          key: `remove:${row.id}`,
          label: row.removed
            ? m(msg("Undo reset"))
            : isNew
              ? m(msg("Remove row"))
              : m(msg("Reset to automatic")),
          render: (trigger) =>
            Button(h, {
              variant: "ghost",
              size: "icon-xs",
              disabled: saving,
              onPress: UsageMessage.PressedRemovePriceRow({ id: row.id }),
              element: trigger(h.button),
            })
              .attr(
                "aria-label",
                row.removed
                  ? m(msg`Undo reset for ${{ model: row.model }}`)
                  : isNew
                    ? m(msg("Remove new model"))
                    : m(msg`Reset price for ${{ model: row.model }} to automatic`),
              )
              .children(LucideIcon(h, isNew ? X : RotateCcw)),
        }),
      ),
    );
};
