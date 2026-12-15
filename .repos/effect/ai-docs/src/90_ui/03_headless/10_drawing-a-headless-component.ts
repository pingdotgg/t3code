/**
 * @title Drawing a headless component
 *
 * Place a headless `Listbox` with a `view` closure and apply its parts to your
 * own markup.
 */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Listbox } from "../fixtures/kit/Listbox.ts"

// Read `fixtures/kit/Listbox.ts` first. It owns the open state, the filter,
// the active row, the keyboard and the ARIA, and its `parts` returns plain
// values (`shown`, `active`) and parts (`trigger`, `popup`, `option`...).

// The templates a new note can start from. Rows go to the Listbox as Schema
// data with only what it filters and announces: an id and a label. Richer
// content, such as the hint, stays here and is looked up by id in the closure.
const templates = [
  { id: "meeting", label: "Meeting notes", hint: "Attendees, agenda, actions" },
  { id: "journal", label: "Journal", hint: "Today, grateful for, tomorrow" },
  { id: "checklist", label: "Checklist", hint: "A list of things to tick off" }
]
const byId = new Map(templates.map((template) => [template.id, template]))

export const TemplatePickerMessage = UiSchema.TaggedEnum({
  PickedTemplate: { id: Schema.String }
})

export const TemplatePickerEvents = UiSchema.TaggedEnum({
  Chose: { id: Schema.String }
})

// A small normal component around the Listbox. A headless child renders
// again whenever its consumer does, because the closure is part of the
// consumer's view. The note editor renders on every keystroke, so it places
// this picker, which renders only when its props or Model change.
export const TemplatePicker = Html.component({
  name: "TemplatePicker",
  // This component owns the picked value. The Listbox only reads it.
  model: Schema.Struct({ picked: Schema.NullOr(Schema.String) }),
  message: TemplatePickerMessage,
  events: TemplatePickerEvents
}).make({
  init: () => ({ picked: null }),
  update: ($, { id }) => $.set({ picked: id }).emit(TemplatePickerEvents.Chose({ id })),
  view: (h, model) =>
    // A headless child is called like any other, with `h`. Its events go
    // through `onEmit` to this component's messages: the Listbox's `Picked`
    // becomes `PickedTemplate`.
    Listbox(h, {
      props: {
        options: templates.map(({ id, label }) => ({ id, label })),
        selected: model.picked
      },
      onEmit: {
        Picked: ({ id }) => TemplatePickerMessage.PickedTemplate({ id })
      },
      // Name the closure's argument after the component, in camel case and in
      // full: `listbox` for a Listbox, `tooltipProvider` for a
      // TooltipProvider. One letter reads like a name the library fixes (`h`
      // for builders, `p` in `parts`, `$` in `update`, `s` for a Scene).
      // Use `parts` for a reserved word such as `switch`, `listboxParts` when
      // the closure also reads a `listbox` variable, and a role prefix for two
      // of one kind nested (`outerDialog`, `innerDialog`). The same rule
      // names parts built outside a closure:
      // `const listbox = Story.parts(Listbox, { model, props })`.
      //
      // The closure is this component's code. Each part takes a builder of
      // its tag and adds ids, refs, ARIA and handlers. Everything else (the
      // class, the labels, the children) is this component's.
      view: (listbox) =>
        h.div.class("template-picker").children(
          listbox.trigger(h.button).children(
            model.picked === null
              ? "Start from a template…"
              : `Template: ${byId.get(model.picked)?.label}`
          ),
          listbox.popup(h.div.attr("aria-label", "Templates")).children(
            listbox.input(h.input.attr("aria-label", "Filter templates")),
            listbox.list(h.ul.attr("aria-label", "Templates")).children(
              listbox.shown.map((option) =>
                // A part can take arguments after the builder: the row.
                listbox.option(
                  h.li.key(option.id).class(
                    listbox.active === option.id && "active"
                  ),
                  option
                ).children(
                  h.strong(option.label),
                  h.span(byId.get(option.id)?.hint ?? "")
                )
              )
            ),
            listbox.shown.length === 0 && h.p("No templates match.")
          )
        )
    })
})
