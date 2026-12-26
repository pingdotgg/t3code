import type * as Component from "effect/ui/Component";
import type * as Html from "effect/ui/html/Html";
import { Field as KitField, Fieldset as KitFieldset } from "effect/ui/kit";

// ui-kit's `Field` links a label, description and error to its control (ids, aria-describedby,
// validity data attributes); `Fieldset` disables every field inside it. These draw them.

export const Root = KitField;
export const FieldsetRoot = KitFieldset;

export type FieldParts = Component.Headless.Parts<typeof KitField>;
export type FieldsetParts = Component.Headless.Parts<typeof KitFieldset>;

/** The column holding label, control, description and error. */
export const Item = <M>(h: Html.H<M>, field: Pick<FieldParts, "root">) =>
  field.root(h.div.attr("data-slot", "field").class("flex flex-col items-start gap-2"));

export const Label = <M>(h: Html.H<M>, field: Pick<FieldParts, "label">) =>
  field.label(
    h.label
      .attr("data-slot", "field-label")
      .class(
        "inline-flex items-center gap-2 text-sm/4 font-medium text-foreground data-disabled:opacity-64",
      ),
  );

/** Needs `described: true` in the field's props, or the kit throws and the field renders blank. */
export const Description = <M>(h: Html.H<M>, field: Pick<FieldParts, "description">) =>
  field.description(
    h.p.attr("data-slot", "field-description").class("text-xs text-muted-foreground"),
  );

/** The error line; `undefined` while the field is valid. */
export const ErrorText = <M>(h: Html.H<M>, field: Pick<FieldParts, "error">) =>
  field.error(h.p.attr("data-slot", "field-error").class("text-xs text-destructive-foreground"));

export const Fieldset = <M>(h: Html.H<M>, fieldset: Pick<FieldsetParts, "root">) =>
  fieldset.root(
    h.fieldset
      .attr("data-slot", "fieldset")
      .class("flex w-full min-w-0 flex-col gap-4 border-0 p-0"),
  );

export const Legend = <M>(h: Html.H<M>, fieldset: Pick<FieldsetParts, "legend">) =>
  fieldset.legend(
    h.div.attr("data-slot", "fieldset-legend").class("text-sm font-semibold text-foreground"),
  );
