/**
 * @title Composing headless components
 *
 * Build a headless tag picker on top of the headless `Listbox` with `p.child`.
 */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Listbox, ListboxOption } from "../fixtures/kit/Listbox.ts"

const TagPickerMessage = UiSchema.TaggedEnum({
  PickedTag: { id: Schema.String },
  ClickedRemove: { id: Schema.String }
})

// The consumer owns the tags, as it owns a Listbox's `selected`, so the
// picker asks for every change as the whole new list.
export const TagPickerEvents = UiSchema.TaggedEnum({
  Updated: { tags: Schema.Array(Schema.String) }
})

export const TagPicker = Html.component({
  name: "TagPicker",
  props: Schema.Struct({
    options: Schema.Array(ListboxOption),
    tags: Schema.Array(Schema.String)
  }),
  // What the status region last announced, for screen readers.
  model: Schema.Struct({ announced: Schema.String }),
  message: TagPickerMessage,
  events: TagPickerEvents
}).make({
  init: () => ({ announced: "" }),
  update: ($, message) => {
    const label = (id: string) => $.props.options.find((option) => option.id === id)?.label ?? id
    return TagPickerMessage.match(message, {
      PickedTag: ({ id }) =>
        $.set({ announced: `Added ${label(id)}` })
          .emit(TagPickerEvents.Updated({ tags: [...$.props.tags, id] })),
      ClickedRemove: ({ id }) =>
        $.set({ announced: `Removed ${label(id)}` }).emit(
          TagPickerEvents.Updated({
            tags: $.props.tags.filter((tag) => tag !== id)
          })
        )
    })
  },
  // `parts` returns `p.child(Listbox, ...)` instead of a record. The
  // TagPicker owns that Listbox: its events go to `onEmit` here and through
  // this `update`, never to the consumer. In place of `view`, `parts`
  // turns the Listbox's parts into the ones the consumer gets, and the
  // consumer's closure type is inferred from what it returns.
  parts: (p, model) => {
    const picked = new Set(p.props.tags)
    return p.child(Listbox, {
      // Only the tags not picked yet are offered.
      props: {
        options: p.props.options.filter((option) => !picked.has(option.id)),
        selected: null
      },
      onEmit: { Picked: ({ id }) => TagPickerMessage.PickedTag({ id }) },
      parts: (listbox) => ({
        // Pass the Listbox's parts through as they are, beside our own.
        ...listbox,
        tags: p.props.options.filter((option) => picked.has(option.id)),
        announced: model.announced,
        remove: p.part(
          "button",
          (b, tag: ListboxOption) =>
            b.attrs({ type: "button", "aria-label": `Remove ${tag.label}` })
              .on("click", TagPickerMessage.ClickedRemove({ id: tag.id }))
        ),
        status: p.part("div", (b) => b.attr("role", "status"))
      })
    })
  }
})

// A consumer places the composed component like any headless one. It sees one
// set of parts and hears only the picker's `Updated`, not that a Listbox is
// inside.
//
// Testing: a `Scene` of `TagPicker` runs its `update`, so `childEmit` can
// stand in for the Listbox. A `Scene` of the consumer refuses `childEmit`
// for the Listbox, because the picker's `update` would never run.
const NoteTagsMessage = UiSchema.TaggedEnum({
  UpdatedTags: { tags: Schema.Array(Schema.String) }
})

const options: ReadonlyArray<ListboxOption> = [
  { id: "work", label: "Work" },
  { id: "home", label: "Home" },
  { id: "ideas", label: "Ideas" }
]

export const NoteTags = Html.component({
  name: "NoteTags",
  model: Schema.Struct({ tags: Schema.Array(Schema.String) }),
  message: NoteTagsMessage
}).make({
  init: () => ({ tags: [] }),
  update: (_, { tags }) => ({ tags }),
  view: (h, model) =>
    TagPicker(h, {
      props: { options, tags: model.tags },
      onEmit: { Updated: ({ tags }) => NoteTagsMessage.UpdatedTags({ tags }) },
      view: (tagPicker) =>
        h.div.class("note-tags").children(
          h.ul.attr("aria-label", "Tags").children(
            tagPicker.tags.map((tag) =>
              h.li.key(tag.id).children(
                tag.label,
                tagPicker.remove(h.button, tag).children("×")
              )
            )
          ),
          tagPicker.trigger(h.button).children("Add a tag"),
          tagPicker.popup(h.div.attr("aria-label", "Add a tag")).children(
            tagPicker.input(h.input.attr("aria-label", "Filter tags")),
            tagPicker.list(h.ul.attr("aria-label", "Tags to add")).children(
              tagPicker.shown.map((option) =>
                tagPicker.option(h.li.key(option.id), option)
                  .children(option.label)
              )
            )
          ),
          tagPicker.status(h.div).children(tagPicker.announced)
        )
    })
})
