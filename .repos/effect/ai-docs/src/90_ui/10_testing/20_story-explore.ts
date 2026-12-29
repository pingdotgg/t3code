/**
 * @title Exploring every order of messages and results
 *
 * Check an invariant across every order of messages and results with
 * `Story.explore`.
 */
import type { Note } from "#domain/Note"
import { assert, describe, it } from "@effect/vitest"
import { Story } from "effect/ui/testing"
import { NoteEditor, NoteEditorMessage, SaveNote } from "../fixtures/notes/components/NoteEditor.ts"

const note: Note = { id: "n1", title: "Shopping", body: "Milk" }
const edited: Note = { ...note, body: "Oat milk" }

// A written Story checks the orders you thought of. In an app, messages
// arrive while saves run, and results come back in any order. `explore`
// searches them breadth first and throws a shortest failing path, written
// as Story steps you can paste into a test. It runs synchronously, so a plain
// `it` is enough. `Story.check` samples random stories instead, for
// components whose state space is too large to search.

// The moves: each message can be sent at any point, and each pending
// `SaveNote` can settle with any of the listed results. A Command issued
// with no entry here fails the search.
const moves = {
  messages: [
    NoteEditorMessage.UpdatedBody({ body: edited.body }),
    NoteEditorMessage.RequestedSave()
  ],
  commands: [[SaveNote, {
    success: ({ note }: { readonly note: Note }) => [
      NoteEditorMessage.SucceededSaveNote({ note }),
      NoteEditorMessage.FailedSaveNote({ reason: "offline" })
    ]
  }]]
} as const

describe("NoteEditor", () => {
  it("never reports a save it doesn't show as saved", () => {
    const { closed } = Story.explore(NoteEditor, { note }, {
      ...moves,
      // Checked after every move, before its events are acknowledged.
      invariant: (story) => story.emitted.every((event) => event.note.body === story.model.saved),
      depth: 4
    })
    // `closed` is true when no move reaches a record not seen yet, so the
    // rule holds at any length. `edits` counts keystrokes, so the editor's
    // records never repeat and the search stops at the depth bound.
    assert.isFalse(closed)
  })

  it("follows a smaller spec of draft and saved", () => {
    // A spec is a plain function over the part of the Model it models. It
    // ignores the fields it doesn't care about, such as `edits`.
    type Text = { readonly draft: string; readonly saved: string }
    const text = ({ draft, saved }: Text): Text => ({ draft, saved })
    const spec = (before: Text, message: typeof NoteEditorMessage.Type): Text => {
      switch (message._tag) {
        case "UpdatedBody":
          return { ...before, draft: message.body }
        case "SucceededSaveNote":
          return { ...before, saved: message.note.body }
        default:
          return before
      }
    }
    // `transition` checks `update` calls only, so check `init` once.
    assert.deepStrictEqual(text(Story.start(NoteEditor, { note }).model), {
      draft: note.body,
      saved: note.body
    })
    Story.explore(NoteEditor, { note }, {
      ...moves,
      // Runs on every `update` call, Command results included.
      transition: ({ after, before, message }) => assert.deepStrictEqual(text(after), spec(text(before), message)),
      depth: 4
    })
  })
})
