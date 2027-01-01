/**
 * @title Reusable view functions
 *
 * Stateless wrappers such as `Card` and `Field` as plain functions of `h`.
 */
import { Schema } from "effect"
import type { View } from "effect/ui"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

// A stateless wrapper is a plain function, not a component: it has no Model
// and no messages, and renders as part of its caller's view. Name it in
// CapitalCase, like a component. Type `h` as `Html.H<M>` so any component's
// view can call it. (A function published in a library types `h` by what it
// uses instead, such as `{ readonly section: ... }`, so it works in any host.)

// The root is the hole: return the builder. The caller chains attributes and
// children onto it, `Card(h).children(...)`, with no children generic. A
// second `.children` call appends, so a function can add its own children
// and still return the builder.
const Card = <M>(h: Html.H<M>) => h.section.class("card")

// A nested hole takes an options object. Keep the children's type inferred
// through `C extends View.Children<M>`, so a child that needs a service still
// adds that service to the caller's requirements. Annotating the option as
// `View.Children<M>` erases them, and `View.Input<M>` rejects such children.
// Pass the array as it is; don't spread it. For optional children, use
// `C extends View.Children<M> = []` so omitted children contribute `never`
// instead of `any` to the caller's requirements.
const Field = <M, C extends View.Children<M>>(h: Html.H<M>, options: {
  readonly label: string
  readonly children: C
}) =>
  h.label.children(
    options.label,
    h.div.class("control").children(options.children)
  )

// A nested hole can also stay a builder. `forward` says what wraps the
// element once it is built, so the caller's chain and children land on the
// inner element, inside the frame.
const Framed = <M>(h: Html.H<M>) => h.div.class("control").forward((control) => h.div.class("frame").children(control))

const ProfileFormMessage = UiSchema.TaggedEnum({
  UpdatedName: { name: Schema.String },
  UpdatedBio: { bio: Schema.String }
})

export const ProfileForm = Html.component({
  name: "ProfileForm",
  model: Schema.Struct({ name: Schema.String, bio: Schema.String }),
  message: ProfileFormMessage
}).make({
  init: () => ({ name: "", bio: "" }),
  update: {
    UpdatedName: ($, { name }) => $.evolve({ name }),
    UpdatedBio: ($, { bio }) => $.evolve({ bio })
  },
  view: (h, model) =>
    Card(h).children(
      Field(h, {
        label: "Name",
        children: [
          h.input.value(model.name).on("input", ({ value }) => ProfileFormMessage.UpdatedName({ name: value }))
        ]
      }),
      // The class and the textarea go on the inner `.control`.
      Framed(h).class("wide").children(
        h.textarea.value(model.bio).on("input", ({ value }) => ProfileFormMessage.UpdatedBio({ bio: value }))
      )
    )
})

// A view function can't hold state, run Commands or be loaded lazily. When
// it needs any of these, make it a component. A piece of one component's
// view that takes its messages is a `Def.fragment` (see the NoteEditor
// fixture).
