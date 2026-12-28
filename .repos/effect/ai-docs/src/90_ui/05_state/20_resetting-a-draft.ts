/**
 * @title Resetting a draft when its value changes
 *
 * Keep a draft beside the value it follows, and react to a prop change, which
 * sends no message.
 */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

// A props change, from a parent or `root.setProps`, dispatches nothing: the
// log records `PropsChanged` and the next `update` reads the new
// `$.props`. To act on the change itself:
//
// - Start a fresh instance: re-key the child on the value.
// - Restart work without resetting the Model: key a Subscription on the prop,
//   `Subscription.make(name, deps, build)`.
// - Work that needs a host node: pass the prop as a mount argument.
//
// So a child can't reset its draft when a `filter` prop changes. A keyed
// Subscription that sends the current value looks like a fix, but it also
// sends at mount, and its message can arrive after a view already ran with
// the new prop and the old draft. Send the reset from whatever changes the
// value instead:
//
// - The URL owns the value: list `Router.subscription` in the component that
//   holds the draft and build the message from the route it passes.
// - Code embedding a root calls `root.send` right after `root.setProps`.
//   One render shows both.
// - Otherwise lift the draft into the component whose `update` changes the
//   value, as below.

const NoteFilterMessage = UiSchema.TaggedEnum({
  UpdatedDraft: { text: Schema.String },
  SubmittedDraft: {},
  ClickedPreset: { filter: Schema.String }
})

export const NoteFilterEvents = UiSchema.TaggedEnum({
  Applied: { filter: Schema.String }
})

const presets = ["#todo", "#meeting", "#idea"]

// The applied filter and the text being typed live together, so a preset can
// replace both in one `update`. An extracted text field would take the draft
// as a controlled prop and emit edits back here.
export const NoteFilter = Html.component({
  name: "NoteFilter",
  model: Schema.Struct({ filter: Schema.String, draft: Schema.String }),
  message: NoteFilterMessage,
  events: NoteFilterEvents
}).make({
  init: () => ({ filter: "", draft: "" }),
  update: ($, message) =>
    NoteFilterMessage.match(message, {
      UpdatedDraft: ({ text }) => $.evolve({ draft: text }),
      SubmittedDraft: () =>
        $.evolve({ filter: $.model.draft }).emit(
          NoteFilterEvents.Applied({ filter: $.model.draft })
        ),
      // Both change before the next view, so the input never shows a stale
      // draft, and it keeps its node and focus.
      ClickedPreset: ({ filter }) =>
        $.set({ filter, draft: filter }).emit(
          NoteFilterEvents.Applied({ filter })
        )
    }),
  view: (h, model) =>
    h.div.class("note-filter").children(
      presets.map((preset) =>
        h.button.key(preset)
          .attrs({ type: "button", "aria-pressed": `${model.filter === preset}` })
          .on("click", NoteFilterMessage.ClickedPreset({ filter: preset }))
          .children(preset)
      ),
      h.form.on("submit", NoteFilterMessage.SubmittedDraft()).children(
        h.input
          .attr("aria-label", "Filter notes")
          .value(model.draft)
          .on("input", ({ value }) => NoteFilterMessage.UpdatedDraft({ text: value })),
        h.button.attr("type", "submit").children("Apply")
      )
    )
})
