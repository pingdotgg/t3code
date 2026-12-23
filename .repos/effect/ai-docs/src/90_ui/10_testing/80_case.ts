/**
 * @title Naming component states with Case
 *
 * Name component states once with `Case`, for Plays and the browser workbench.
 */
import type { Note } from "#domain/Note"
import { layer } from "@effect/vitest"
import { Effect } from "effect"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing"
import { Case, TestHost } from "effect/ui/testing"
import { NoteEditorMessage, NoteEditorNoDeps, SaveNote } from "../fixtures/notes/components/NoteEditor.ts"
import { Notes } from "../fixtures/notes/services/Notes.ts"

const note: Note = { id: "n1", title: "Shopping", body: "Milk" }
const body = HtmlLocator.role("textbox", { name: "Body" })

const NoteEditorTest = NoteEditorNoDeps.pipe(Component.provide(SaveNote.layer))

// In an app the cases go in `NoteEditor.cases.ts`, next to the component.
// With `DevToolsVite.plugin({ workbench: { cases: "/src/**/*.cases.ts" } })`
// the dev server shows each one at `/__workbench/NoteEditor/<key>`, so a
// state that is awkward to reach by clicking is one URL away. Each case
// carries its own Layer, so it mounts the same way in a test and in the
// browser.
export const NoteEditorCases = Case.make(NoteEditorTest, {
  clean: { props: { note }, layer: Notes.layerMemory([note]) },
  // Messages are sent once it mounts, through the real `update`.
  edited: {
    props: { note },
    messages: [NoteEditorMessage.UpdatedBody({ body: "Oat milk" })],
    layer: Notes.layerMemory([note])
  },
  // A Model skips `init`. Use it for a state no message reaches cheaply,
  // such as a failure from the server.
  failed: {
    props: { note },
    model: {
      draft: "Oat milk",
      saved: note.body,
      edits: 1,
      error: "You are offline",
      confirming: false,
      actionsOpen: false
    },
    layer: Notes.layerMemory([note])
  }
})

layer(TestHost.layer())("NoteEditor cases", (it) => {
  it.effect("start from their messages or Model", () =>
    Effect.gen(function*() {
      const edited = yield* HtmlPlay.fromCase(NoteEditorCases.edited)
      yield* edited.expect(body).toHaveValue("Oat milk")

      const failed = yield* HtmlPlay.fromCase(NoteEditorCases.failed)
      yield* failed.expect(HtmlLocator.role("alert")).toHaveText(
        "You are offline"
      )
    }))
})
