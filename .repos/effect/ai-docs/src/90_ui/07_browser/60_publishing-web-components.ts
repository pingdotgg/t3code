/**
 * @title Publishing a component as a web component
 *
 * Publish a component as a web component with `BrowserHost.defineElement`.
 */
import { Effect, Layer, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { Scene } from "effect/ui/testing"

// What the widget tells the host page. Emissions must be tagged: each is
// dispatched on the element as a bubbling, composed `CustomEvent` named by
// the lowercased `_tag`, with the emission as `detail`, so this one is
// `followednote`.
const FollowNoteEvents = UiSchema.TaggedEnum({
  FollowedNote: { noteId: Schema.String },
  UnfollowedNote: { noteId: Schema.String }
})

// An ordinary component. Nothing in it knows it will be a custom element,
// so it is tested like any other.
export const FollowNote = Html.component({
  name: "FollowNote",
  props: Schema.Struct({ noteId: Schema.String, compact: Schema.Boolean }),
  model: Schema.Struct({ following: Schema.Boolean }),
  message: Schema.Literal("ClickedFollow"),
  events: FollowNoteEvents
}).make({
  init: () => ({ following: false }),
  update: ($) =>
    $.evolve({ following: !$.model.following }).emit(
      $.model.following
        ? FollowNoteEvents.UnfollowedNote({ noteId: $.props.noteId })
        : FollowNoteEvents.FollowedNote({ noteId: $.props.noteId })
    ),
  view: (h, model) =>
    h.button.attr("aria-pressed", `${model.following}`)
      .on("click", "ClickedFollow")
      .children(
        h.props.compact ? "★" : model.following ? "Following" : "Follow"
      )
})

// Defines `<follow-note>` while the Layer is built. `props` is every
// instance's starting props, and each key is also an element property.
// `attributes` decodes kebab-case attributes, so `note-id="n1"` sets
// `noteId`. Writing either updates the props and keeps the Model. Every
// instance mounts its own root, sharing the Layer's services.
export const FollowNoteElement = BrowserHost.defineElement(
  "follow-note",
  FollowNote,
  {
    props: { noteId: "", compact: false },
    attributes: { noteId: Schema.String },
    // Optional: a shadow root, with styles the page's CSS can't reach.
    shadow: { styles: ["button { font: inherit; }"] }
  }
)

// The host page uses it as plain HTML:
//
//   <follow-note note-id="n1"></follow-note>
//   el.addEventListener("followednote", (e) => track(e.detail.noteId))
//   el.compact = true
//
// In the entry module of the bundle that ships the element:
Layer.launch(FollowNoteElement).pipe(Effect.runFork)

export const followed = Effect.gen(function*() {
  const s = yield* Scene.make(FollowNote, { noteId: "n1", compact: false })
  s.click("Follow")
    .emitted(FollowNoteEvents.FollowedNote({ noteId: "n1" }))
    .click("Following")
    .emitted(FollowNoteEvents.UnfollowedNote({ noteId: "n1" }))
})
