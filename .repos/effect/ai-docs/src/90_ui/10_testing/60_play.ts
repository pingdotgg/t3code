/**
 * @title Running a component for real with an HtmlPlay
 *
 * Mount on `TestHost` with real Commands over test Layers, and move time with
 * `TestClock`.
 */
import type { Note } from "#domain/Note"
import { assert, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing"
import { TestHost } from "effect/ui/testing"
import { NoteEditorEvents, NoteEditorNoDeps, SaveNote } from "../fixtures/notes/components/NoteEditor.ts"
import { Notes } from "../fixtures/notes/services/Notes.ts"

// In an app: `notes/components/NoteEditor.play.test.ts`. Write a Play for
// what crosses a boundary: a child's real view, a Command's real body, a
// Subscription on the clock, the Router, a Layer. Write few of them. A Story or
// Scene that fails points closer to the cause.
const note: Note = { id: "n1", title: "Shopping", body: "Milk" }
const edited: Note = { ...note, body: "Oat milk" }
const body = HtmlLocator.role("textbox", { name: "Body" })

// `NoteEditor` provides the app's Layers, and an inner provide wins over an
// outer one. So a test starts from `NoteEditorNoDeps` and provides its own:
// the real `SaveNote`, over a `Notes` the test supplies below.
const NoteEditorTest = NoteEditorNoDeps.pipe(Component.provide(SaveNote.layer))

// Provide the host beneath the test's Layers with `Layer.provideMerge`, so
// their fibers run on the host's scheduler and every step settles them with
// the tree. A Layer merged beside the host with `Layer.mergeAll` runs on the
// default scheduler, and a step can read the tree before it has caught up.
layer(Notes.layerMemory([note]).pipe(Layer.provideMerge(TestHost.layer())), {
  buildPerTest: true
})("NoteEditor", (it) => {
  it.effect("autosaves an edit after two seconds", () =>
    Effect.gen(function*() {
      const notes = yield* Notes
      const play = yield* HtmlPlay.make(NoteEditorTest, { note })

      // Every step is an Effect, `expect` included, so `yield*` each one. A
      // step settles before it acts and again after, so the work it caused
      // has finished before the next line runs.
      yield* play.type(body, edited.body)

      // The TestClock owns time. Adjusting it fires the autosave
      // Subscription's sleep, and the next step settles the save it starts.
      yield* TestClock.adjust("2 seconds")
      yield* play.expect(HtmlLocator.role("button", { name: "Save" }))
        .toBeDisabled()
      assert.deepStrictEqual(yield* notes.get(note.id), edited)

      // Commands, events and sends need no acknowledgement in a Play, since
      // real code answered them. The root's events are still readable.
      assert.deepStrictEqual(play.root.emitted, [
        NoteEditorEvents.Saved({ note: edited })
      ])
    }))
})
