/**
 * @title Testing a headless component and its wrapper
 *
 * Test parts with `Story.parts`, and a headless component's wrapper in a Play.
 */
import type { Note } from "#domain/Note"
import { ListNotes } from "#queries/ListNotes"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing"
import { Story, TestHost } from "effect/ui/testing"
import { Listbox } from "../fixtures/kit/Listbox.ts"
import { NoteLinkPickerEvents, NoteLinkPickerNoDeps } from "../fixtures/notes/components/NoteLinkPicker.ts"

const note: Note = { id: "n1", title: "Shopping", body: "Milk" }
const recipes: Note = { id: "n2", title: "Recipes", body: "Soup" }

// Name the parts after the component in camel case, as a consumer's closure
// does: `listbox`, never a one-letter name.
describe("Listbox", () => {
  it("filters and highlights from the Model", () => {
    // Parts are plain values plus builders, computed from a Model and props,
    // so they need no runtime. Test keyboard navigation, highlight and
    // typeahead here, in the headless component, not in every wrapper.
    const listbox = Story.parts(Listbox, {
      props: {
        options: [{ id: "a", label: "Apples" }, { id: "b", label: "Bread" }],
        selected: null
      },
      model: { open: true, query: "br", active: "b", typed: "" }
    })
    assert.deepStrictEqual(listbox.shown.map((option) => option.id), ["b"])
    assert.strictEqual(listbox.active, "b")
  })
})

// A wrapper's Scene renders the headless child's parts, but doesn't run the
// child's `update`, so a click only the child handles throws there. Test the
// wrapper in a Play: each event it maps in `onEmit`, and the props it feeds
// back. A missing `onEmit` handler is already a compile error.
layer(
  ListNotes.toLayer(() => Effect.succeed([note, recipes])).pipe(
    Layer.provideMerge(TestHost.layer())
  ),
  { buildPerTest: true }
)("NoteLinkPicker", (it) => {
  it.effect("links the picked note and shows it as selected", () =>
    Effect.gen(function*() {
      const play = yield* HtmlPlay.make(NoteLinkPickerNoDeps, { noteId: note.id })
      yield* play.keydown(
        HtmlLocator.role("button", { name: "Link to a note…" }),
        "ArrowDown"
      )
      yield* play.keydown(
        HtmlLocator.role("combobox", { name: "Filter notes" }),
        "Enter"
      )
      // The Listbox's `Picked` became the wrapper's `Linked`.
      assert.deepStrictEqual(play.root.emitted, [
        NoteLinkPickerEvents.Linked({ id: recipes.id })
      ])
      // Reopen with a click to check the `selected` prop fed back by the
      // wrapper. `ArrowDown` would move past that option.
      yield* play.click(
        HtmlLocator.role("button", { name: `Linked: ${recipes.title}` })
      )
      yield* play.expect(HtmlLocator.role("option", { name: /^Recipes/ }))
        .toHaveAttribute("aria-selected", "true")
    }))
})
