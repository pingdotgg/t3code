/**
 * @title Scenes of parents: query results, children and slots
 *
 * Scenes of parents: `loaded` query results, `childEmit` and slot content.
 */
import type { Note } from "#domain/Note"
import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Scene } from "effect/ui/testing"
import { Collapsible } from "../fixtures/kit/Collapsible.ts"
import { NoteEditor, NoteEditorEvents } from "../fixtures/notes/components/NoteEditor.ts"
import { NotePageNoDeps } from "../fixtures/pages/notes/NotePage.ts"

const note: Note = { id: "n1", title: "Shopping", body: "Milk" }

describe("NotePage", () => {
  it.effect("shows a notice when its editor saves", () =>
    Effect.gen(function*() {
      // A Scene runs no Layers, so it takes the component without its
      // provided Layers. Its queries never fetch: the test writes each result.
      const s = yield* HtmlScene.make(NotePageNoDeps, { id: note.id })
      // Load steps take the query's name from `queries`. `loaded` writes the
      // `note` result as the runtime would, then re-renders. To start from a
      // result without sending the query's `onChange` message, pass it to
      // `given`: `s.given(model, { note })`. Until a result arrives, a
      // message step throws, since the runtime would still be loading.
      s.loaded("note", note)
        .expect(HtmlLocator.role("heading", { name: note.title })).toExist()
        // A child is a leaf in a Scene: the parent's view shows the content
        // it passed to the Collapsible's slots, but no child's own view
        // runs. `childEmit` stands in for what the editor would emit, found
        // by its component and then its key.
        .childEmit(NoteEditor, note.id, NoteEditorEvents.Saved({ note }))
        .expect(HtmlLocator.role("status")).toHaveText("Saved")
    }))
})

describe("Collapsible", () => {
  it.effect("places what a parent passes, and hides the body", () =>
    Effect.gen(function*() {
      // `slots` stands in for a parent's content. Its `h` has no messages,
      // since the content's handlers would send the parent's, not the
      // Collapsible's. `Scene` and `Locator` work with any host; the
      // `Html` versions add HTML events and assertions on fields.
      const s = yield* Scene.make(Collapsible, {}, {
        slots: (h) => ({ summary: h.el("h2", "Groceries"), body: h.el("p", "Milk") })
      })
      s.click("Hide")
        // `toHaveAttributes` checks several at once and reports every one
        // that differs. `false` means absent.
        .expect(Locator.text("Show")).toHaveAttributes({
          "aria-expanded": "false",
          disabled: false
        })
        .expect(Locator.tag("h2")).toHaveText("Groceries")
        .expect(Locator.text("Milk")).toBeAbsent()
    }))
})
