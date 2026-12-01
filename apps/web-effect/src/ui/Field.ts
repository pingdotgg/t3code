import type { Component } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Field as KitField, Fieldset as KitFieldset } from "@effect/ui-kit";

import { withBaseClass } from "./internal.ts";

// ui-kit's `Field` links a label, description and error to its control (ids, aria-describedby,
// validity data attributes); `Fieldset` disables every field inside it. These draw them.

export const Root = KitField;
export const FieldsetRoot = KitFieldset;

export type FieldParts = Component.Headless.Parts<typeof KitField>;
export type FieldsetParts = Component.Headless.Parts<typeof KitFieldset>;

/** The column holding label, control, description and error. */
export const Item = <M>(h: Html.H<M>, field: Pick<FieldParts, "root">) =>
  field.root(withBaseClass(h.div.attr("data-slot", "field"), "flex flex-col items-start gap-2"));

export const Label = <M>(h: Html.H<M>, field: Pick<FieldParts, "label">) =>
  field.label(
    withBaseClass(
      h.label.attr("data-slot", "field-label"),
      "inline-flex items-center gap-2 text-sm/4 font-medium text-foreground data-disabled:opacity-64",
    ),
  );

/** Needs `described: true` in the field's props, or the kit throws and the field renders blank. */
export const Description = <M>(h: Html.H<M>, field: Pick<FieldParts, "description">) =>
  field.description(
    withBaseClass(h.p.attr("data-slot", "field-description"), "text-xs text-muted-foreground"),
  );

/** The error line; `undefined` while the field is valid. */
export const ErrorText = <M>(h: Html.H<M>, field: Pick<FieldParts, "error">) =>
  field.error(
    withBaseClass(h.p.attr("data-slot", "field-error"), "text-xs text-destructive-foreground"),
  );

export const Fieldset = <M>(h: Html.H<M>, fieldset: Pick<FieldsetParts, "root">) =>
  fieldset.root(
    withBaseClass(
      h.fieldset.attr("data-slot", "fieldset"),
      "flex w-full min-w-0 flex-col gap-4 border-0 p-0",
    ),
  );

export const Legend = <M>(h: Html.H<M>, fieldset: Pick<FieldsetParts, "legend">) =>
  fieldset.legend(
    withBaseClass(
      h.div.attr("data-slot", "fieldset-legend"),
      "text-sm font-semibold text-foreground",
    ),
  );
