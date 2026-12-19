/**
 * @title Styling the kit once in app view functions
 *
 * Style kit components once in the app's own view functions and components.
 */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Field, Input, Switch } from "effect/ui/kit"

// These wrappers belong in the app's top-level `components/` folder, shared
// by every feature. Typing `h` as `Html.H<M>` lets any component's view
// call them with its own message type.

// `Switch` keeps no state, so it is a plain view function: no instance, no
// `key` and no `onEmit`. Its event is an `on<Event>` option that returns
// the caller's message.
export const SettingSwitch = <M>(h: Html.H<M>, options: {
  readonly label: string
  readonly checked: boolean
  readonly onToggle: (checked: boolean) => M
}) =>
  Switch(h, {
    props: { checked: options.checked },
    onToggle: ({ checked }) => options.onToggle(checked),
    view: (parts) =>
      // A `<label>` around the root names the switch.
      h.label.class("setting").children(
        parts.root(h.button.class("switch")).children(
          parts.thumb(h.span.class("switch-thumb"))
        ),
        options.label
      )
  })

// `Field` is a headless component: an instance tracks focus and touched
// state and generates the ids. Two calls under one parent each need a key,
// so the wrapper takes one. Use a stable name, never a list index.
export const TextField = <M>(h: Html.H<M>, options: {
  readonly key: string
  readonly label: string
  readonly value: string
  readonly error: string | null
  readonly onUpdate: (value: string) => M
}) =>
  Field(h, {
    key: options.key,
    props: { invalid: options.error !== null },
    view: (field) =>
      field.root(h.div.class("text-field")).children(
        field.label(h.label.class("text-field-label")).children(options.label),
        Input(h, {
          element: field.control(h.input.class("text-field-input")),
          props: { value: options.value },
          onUpdate: ({ value }) => options.onUpdate(value)
        }),
        field.error(h.p.class("text-field-error"))?.children(options.error)
      )
  })

// The stylesheet that goes with them. State comes from the data attributes
// the parts write, so no class changes with the Model:
//
//   .switch[data-checked] { background: var(--accent) }
//   .switch-thumb { transition: translate 120ms }
//   .switch-thumb[data-checked] { translate: 1rem }
//   .text-field[data-focused] .text-field-label { color: var(--accent) }
//   .text-field[data-invalid] .text-field-input { border-color: var(--danger) }

export const NoteSettingsMessage = UiSchema.TaggedEnum({
  UpdatedTitleField: { title: Schema.String },
  UpdatedTagsField: { tags: Schema.String },
  ToggledPinnedSwitch: { pinned: Schema.Boolean },
  ToggledSharedSwitch: { shared: Schema.Boolean }
})

// A feature component uses the wrappers and never repeats the markup.
export const NoteSettings = Html.component({
  name: "NoteSettings",
  model: Schema.Struct({
    title: Schema.String,
    tags: Schema.String,
    pinned: Schema.Boolean,
    shared: Schema.Boolean
  }),
  message: NoteSettingsMessage
}).make({
  init: () => ({ title: "", tags: "", pinned: false, shared: false }),
  update: {
    UpdatedTitleField: ($, { title }) => $.evolve({ title }),
    UpdatedTagsField: ($, { tags }) => $.evolve({ tags }),
    ToggledPinnedSwitch: ($, { pinned }) => $.evolve({ pinned }),
    ToggledSharedSwitch: ($, { shared }) => $.evolve({ shared })
  },
  view: (h, model) =>
    h.section(
      TextField(h, {
        key: "title",
        label: "Title",
        value: model.title,
        error: model.title.trim() === "" ? "A note needs a title" : null,
        onUpdate: (title) => NoteSettingsMessage.UpdatedTitleField({ title })
      }),
      TextField(h, {
        key: "tags",
        label: "Tags",
        value: model.tags,
        error: null,
        onUpdate: (tags) => NoteSettingsMessage.UpdatedTagsField({ tags })
      }),
      // View functions need no key, however many the view draws.
      SettingSwitch(h, {
        label: "Pinned",
        checked: model.pinned,
        onToggle: (pinned) => NoteSettingsMessage.ToggledPinnedSwitch({ pinned })
      }),
      SettingSwitch(h, {
        label: "Shared",
        checked: model.shared,
        onToggle: (shared) => NoteSettingsMessage.ToggledSharedSwitch({ shared })
      })
    )
})
