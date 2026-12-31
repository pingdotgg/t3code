/**
 * @title Validating a form
 *
 * Field rules, a cross-field rule, the `onBlur` mode and a requirements
 * checklist.
 */
import { Option, Schema } from "effect"
import { UiSchema, Validation } from "effect/ui"
import { Html } from "effect/ui/html"

const Rule = Validation.Rule

// `mode: "onBlur"` shows a field's result once the user leaves it. Every
// field shows after a tried submit, whatever the mode.
export const PublishValidation = Validation.make({
  title: { required: "Give the page a title", rules: [Rule.maxLength(80)] },
  // `checklist` lists these messages met or not, so each one is written as
  // a requirement that reads right either way.
  slug: {
    required: "Pick an address",
    rules: [
      Rule.minLength(3, "At least 3 characters"),
      Rule.pattern(/^[a-z0-9-]+$/, "Only lowercase letters, digits and -"),
      [(slug) => !slug.startsWith("-"), "Doesn't start with -"]
    ]
  },
  publishOn: { required: "Pick a date" },
  // A predicate also gets every value, so a rule that compares two fields
  // sits on the field that shows the error. Date inputs hold "YYYY-MM-DD",
  // which compares as text. No `required`: an empty field is fine.
  unpublishOn: {
    rules: [[(end, values) => end > values.publishOn, "Must be after the publish date"]]
  }
}, { mode: "onBlur" })

const FieldName = Schema.Literals(["title", "slug", "publishOn", "unpublishOn"])

export const PublishFormMessage = UiSchema.TaggedEnum({
  ChangedField: { name: FieldName, value: Schema.String },
  LeftField: { name: FieldName },
  SubmittedForm: {}
})

export const PublishFormEvents = UiSchema.TaggedEnum({
  Published: { title: Schema.String, slug: Schema.String, publishOn: Schema.String }
})

export const PublishForm = Html.component({
  name: "PublishForm",
  // The Model holds the form's `State`: the values as typed, which fields
  // were edited or left, and whether a submit was tried. Never an error.
  model: Schema.Struct({ form: PublishValidation.State }),
  message: PublishFormMessage,
  events: PublishFormEvents
}).make({
  init: () => ({
    form: PublishValidation.init({ title: "", slug: "", publishOn: "", unpublishOn: "" })
  }),
  update: {
    ChangedField: ($, { name, value }) => $.evolve({ form: PublishValidation.change(name, value) }),
    LeftField: ($, { name }) => $.evolve({ form: PublishValidation.blur(name) }),
    // `validate` is pure: `update` calls it to gate the submit, `view` to
    // draw the errors. `value` is `Some` only when every field passes.
    SubmittedForm: ($) => {
      const form = PublishValidation.submit($.model.form)
      return Option.match(PublishValidation.validate(form).value, {
        onNone: () => ({ form }),
        onSome: ({ publishOn, slug, title }) =>
          $.set({ form }).emit(PublishFormEvents.Published({ title, slug, publishOn }))
      })
    }
  },
  view: (h, { form }) => {
    const { fields } = PublishValidation.validate(form)

    const field = (name: typeof FieldName.Type, label: string, type = "text") =>
      h.div(
        h.label.attr("for", h.id(name)).children(label),
        h.input.attrs({
          id: h.id(name),
          type,
          "aria-invalid": fields[name]._tag === "Invalid" ? "true" : undefined,
          "aria-describedby": h.id(`${name}-error`)
        }).value(fields[name].value)
          .on("input", ({ value }) => PublishFormMessage.ChangedField({ name, value }))
          .on("blur", PublishFormMessage.LeftField({ name })),
        h.p.attr("id", h.id(`${name}-error`)).children(
          fields[name]._tag === "Invalid" ? fields[name].errors[0] : null
        )
      )

    // `novalidate` keeps the browser's own checks out of the way: these
    // rules are the only ones, and they run the same in tests and on the server.
    return h.form.attr("novalidate", "").on("submit", PublishFormMessage.SubmittedForm()).children(
      field("title", "Title"),
      field("slug", "Address"),
      // The checklist ignores the mode, so it shows from the first render.
      h.ul.attr("aria-label", "Address requirements").children(
        PublishValidation.checklist(form, "slug").map(({ message, met }) => h.li.class(met && "met").children(message))
      ),
      field("publishOn", "Publish on", "date"),
      field("unpublishOn", "Unpublish on", "date"),
      h.button.attr("type", "submit").children("Publish")
    )
  }
})
