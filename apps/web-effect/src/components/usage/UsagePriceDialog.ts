import type { Html } from "@effect/ui/html";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { Plus, RotateCcw, X } from "lucide";

import { Button, Dialog, Input, Label, LucideIcon, Table, Tooltip } from "../../ui/index.ts";
import { interleave, part } from "../workflows/workflowUi.ts";
import { UsageMessage, type PriceDialog } from "./usageModel.ts";
import { USAGE_PRICE_FIELDS, type UsagePriceRow } from "./usagePrices.ts";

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

/**
 * apps/web's UsagePriceOverrides for the primary environment: saved custom models are rows by
 * their ID, new rows take an ID, and a mapped model shows what it counts as instead of rates.
 */
export const UsagePriceDialog = (
  h: H,
  options: {
    readonly m: MFunctionType;
    readonly dialog: PriceDialog;
    /** The "Apply to" button's label. */
    readonly selection: string;
    /** Where the changes go, for the footer and the save status. */
    readonly destination: string;
    readonly changed: boolean;
    readonly saving: boolean;
  },
) => {
  const { m, dialog, saving } = options;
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
                Button(h, { variant: "outline", size: "sm", disabled: true })
                  .class("min-w-0")
                  .children(h.span.class("truncate").children(options.selection)),
              ),
              h.span
                .class("text-xs text-muted-foreground")
                .children(m(msg("USD / million tokens"))),
            ),
            h.div.class("min-w-0 overflow-hidden rounded-lg border border-border").children(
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
                          disabled: saving,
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
                          Table.Cell(h)
                            .attr("colspan", "7")
                            .class("text-center whitespace-normal")
                            .children(
                              h.p
                                .class("py-6 text-muted-foreground")
                                .children(
                                  m(msg("No custom prices or mappings. Add a row to set one.")),
                                ),
                            ),
                        )
                      : dialog.rows.map((row) => PriceRow(h, m, row, saving)),
                  ),
                ),
            ),
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                m(
                  msg(
                    "Blank cache rates use the input price. Enter 0 for free tokens. A mapped model’s usage counts as the model it maps to.",
                  ),
                ),
              ),
            dialog.error === null
              ? null
              : h.p.attr("role", "alert").class("text-xs text-destructive").children(dialog.error),
            dialog.saved
              ? h.div
                  .attr("role", "status")
                  .class("grid gap-1 text-xs")
                  .children(
                    h.div
                      .class("flex justify-between gap-3")
                      .children(
                        h.span
                          .class("truncate text-muted-foreground")
                          .children(options.destination),
                        h.span.class("text-muted-foreground").children(m(msg("Saved"))),
                      ),
                  )
              : null,
          ),
          Dialog.Footer(h, { variant: "bare" })
            .class("items-center sm:justify-between")
            .children(
              h.span.class("text-xs text-muted-foreground").children(
                options.changed
                  ? m(
                      msg("Changes apply to {destination}", {
                        destination: options.destination,
                      }),
                    )
                  : "",
              ),
              h.div.class("flex w-full flex-wrap justify-end gap-2 sm:w-auto").children(
                options.changed
                  ? Button(h, {
                      variant: "ghost",
                      disabled: saving,
                      onPress: UsageMessage.PressedDiscardPriceChanges(),
                    }).children(m(msg("Discard changes")))
                  : null,
                Button(h, {
                  disabled: saving || !options.changed,
                  onPress: UsageMessage.SubmittedPrices(),
                }).children(saving ? m(msg("Saving…")) : m(msg("Save changes"))),
              ),
            ),
        ],
      }),
  });
};

const PriceRow = (h: H, m: MFunctionType, row: UsagePriceRow, saving: boolean) => {
  const isNew = row.original === null;
  const modelName = row.model || m(msg("new model"));
  const alias = row.alias.trim();
  return Table.Row(h)
    .key(row.id)
    .children(
      Table.Cell(h)
        .class("whitespace-normal")
        .children(
          isNew
            ? priceInput(h, row, "model", { disabled: saving })
                .attr("aria-label", m(msg("New model ID")))
                .attr("placeholder", m(msg("Model ID")))
            : h.span
                .class("block break-all", row.removed ? "text-muted-foreground line-through" : "")
                .children(row.model),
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
                .attr("aria-label", m(msg("Map {model} to model", { model: modelName })))
                .attr("placeholder", isNew ? m(msg("Optional")) : m(msg("None"))),
            ),
      row.removed
        ? null
        : alias !== ""
          ? [
              Table.Cell(h)
                .key("counted")
                .attr("colspan", "4")
                .class("whitespace-normal")
                .children(
                  h.span.class("break-all text-muted-foreground").children(
                    interleave(m(msg("Counted as {alias}", { alias: part("alias") })), {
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
                      m(
                        msg("{field} price for {model}", {
                          field: m(field.label),
                          model: modelName,
                        }),
                      ),
                    )
                    .attr("inputmode", "decimal")
                    .attr(
                      "placeholder",
                      field.optional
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
                  ? m(msg("Undo reset for {model}", { model: row.model }))
                  : isNew
                    ? m(msg("Remove new model"))
                    : m(msg("Reset price for {model} to automatic", { model: row.model })),
              )
              .children(LucideIcon(h, isNew ? X : RotateCcw)),
        }),
      ),
    );
};
