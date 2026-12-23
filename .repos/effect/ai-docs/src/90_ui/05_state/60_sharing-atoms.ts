/**
 * @title Sharing effect Atoms with components
 *
 * Share effect Atoms with components through `UiAtom.share` and
 * `UiAtom.family`.
 */
import { Effect, Layer, Schema } from "effect"
import { Atom, AtomRegistry } from "effect/reactivity"
import { UiAtom, UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"

// Use an Atom as the owner when the state already lives in Atoms, or code
// outside the tree reads and writes it too: here a global keyboard shortcut
// and a sync worker. State only the tree uses still belongs in a Model.
//
// The Atom stays mounted only while a reader is, so give it `Atom.keepAlive`
// or an idle TTL, or it resets when the last reader unmounts.
export const themeAtom = Atom.make<"light" | "dark">("light").pipe(
  Atom.keepAlive
)
export const starredAtom = Atom.family((_id: string) => Atom.make(false).pipe(Atom.keepAlive))

// A shared key that readers list in `reads`, like an owner component. There
// is no owner above, so `optional` and `report` don't apply, and a reader
// requires `AtomRegistry` instead of `Component.Shared<...>`.
export const Theme = UiAtom.share(themeAtom, {
  name: "Theme",
  schema: Schema.Literals(["light", "dark"])
})
// One Atom per note: each reader picks its member with `select`.
export const Starred = UiAtom.family(starredAtom, {
  name: "Starred",
  schema: Schema.Boolean
})

const StarButtonMessage = UiSchema.TaggedEnum({ Clicked: {} })

export const StarButton = Html.component({
  name: "StarButton",
  props: Schema.Struct({ noteId: Schema.String, title: Schema.String }),
  model: Schema.Null,
  message: StarButtonMessage,
  reads: {
    // When `noteId` changes, the reader moves to the new member before it
    // renders. It keeps its Model and gets no `onChange`.
    starred: { owner: Starred, select: (_model, props) => props.noteId },
    theme: Theme
  }
}).make({
  init: () => null,
  // `set` and `refresh` are silent Commands that write the Atom in this
  // component's registry, and the log shows them as `Starred.set`.
  update: ($) => $.run(Starred.set($.props.noteId, !$.reads.starred)),
  view: (h) =>
    h.button
      .class(`star-${h.reads.theme}`)
      .attrs({
        "aria-pressed": `${h.reads.starred}`,
        "aria-label": `Star ${h.props.title}`
      })
      .on("click", StarButtonMessage.Clicked())
      .children(h.reads.starred ? "★" : "☆")
})

// Code outside the tree needs the same registry the components read, so
// create it once at module level and provide it with `Layer.succeed`.
// `AtomRegistry.layer` would build a fresh one per mount (with
// @effect/ui-native, one per surface).
export const registry = AtomRegistry.make()

document.addEventListener("keydown", (event) => {
  if (event.key === "d" && event.altKey) {
    registry.set(themeAtom, registry.get(themeAtom) === "dark" ? "light" : "dark")
  }
})

const Main = BrowserHost.mount(
  StarButton,
  { noteId: "welcome", title: "Welcome" },
  document.getElementById("app")!
).pipe(Layer.provide(Layer.succeed(AtomRegistry.AtomRegistry, registry)))

Layer.launch(Main).pipe(Effect.runFork)

// On the server each request has its own registry, read as the page renders,
// so an `AsyncResult` Atom renders as `Initial` unless the app waits for it.
// `Atom.searchParam` and the window-focus Atoms only work in a browser. In a
// `Story` or `Scene`, `.shared(Starred, true)` gives a reader the value.
