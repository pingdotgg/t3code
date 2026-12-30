/**
 * @title Testing what a user sees with an HtmlScene
 *
 * Type, click and press keys through the real view and query elements by role.
 */
import type { Note } from "#domain/Note"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { NoteEditor, NoteEditorEvents, NoteEditorMessage, SaveNote } from "../fixtures/notes/components/NoteEditor.ts"

// In an app: `notes/components/NoteEditor.scene.test.ts`. A Scene can only do
// what the view allows, so a click reaches `update` only through a handler
// the view put on the element. There is no `send` and no Model to read.
// Like a Story, it runs no effects: Commands wait for `resolve`, and every
// step follows the same acknowledgement rule.
const note: Note = { id: "n1", title: "Shopping", body: "Milk" }
const edited: Note = { ...note, body: "Oat milk" }

// Locate controls the way a user and a screen reader find them: by role and
// accessible name. A plain string, as in `click("Save")`, matches text.
const body = HtmlLocator.role("textbox", { name: "Body" })
const save = HtmlLocator.role("button", { name: "Save" })

describe("NoteEditor", () => {
  it.effect("saves the draft and tells its parent", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(NoteEditor, { note })
      // `type` sends the `input` event the browser host would send.
      s.type(body, edited.body)
        // A field's value is a property, not an attribute: `toHaveValue`
        // reads it.
        .expect(body).toHaveValue(edited.body)
        // A submit button submits its form, with the fields read from the
        // view, so this runs the form's `submit` handler.
        .click(save)
        .expectExact(SaveNote)
        // `h.isRunning(SaveNote)` is derived from the pending Commands.
        .expect(HtmlLocator.role("button", { name: "Saving…" }))
        .toBeDisabled(false)
        .resolve(SaveNote, NoteEditorMessage.SucceededSaveNote({ note: edited }))
        .emitted(NoteEditorEvents.Saved({ note: edited }))
        .expect(save).toBeDisabled()
    }))

  it.effect("saves on Ctrl+S instead of opening the browser's save dialog", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(NoteEditor, { note })
      s.type(body, edited.body).keydown(body, "s", { ctrl: true })
      // Whether the last interaction cancelled the browser's default. The
      // next step resets it.
      assert.isTrue(s.defaultPrevented)
      s.expectExact(SaveNote)
        .resolve(SaveNote, NoteEditorMessage.SucceededSaveNote({ note: edited }))
        .emitted(NoteEditorEvents.Saved({ note: edited }))
    }))

  it.effect("shows why a save failed", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(NoteEditor, { note })
      // `submit` submits the form that holds the element.
      s.type(body, edited.body)
        .submit(body)
        .resolve(
          SaveNote,
          NoteEditorMessage.FailedSaveNote({ reason: "You are offline" })
        )
        .expect(HtmlLocator.role("alert")).toHaveText("You are offline")
    }))
})
