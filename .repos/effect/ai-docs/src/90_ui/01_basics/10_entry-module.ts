/**
 * @title Mounting an app from an entry module
 *
 * Mount a large component from an entry module that provides only platform
 * Layers.
 */
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
// Only the `effect/ui/html` modules need the DOM lib types. `effect/ui` and
// `effect/ui/testing` are host-neutral, so shared logic can live there.
import { BrowserHost } from "effect/ui/html"
// An entry module defines no components. It imports them from the app:
//
// - `fixtures/domain/Note.ts`: the Schema, the errors and `NotesTag`
// - `fixtures/notes/services/Notes.ts`: the service all the I/O goes through
// - `fixtures/notes/components/NoteEditor.ts`: a component too large for one
//   `make` call. Its definition, `NoteEditorDef`, types the update slices,
//   fragments and view that are written apart and joined by `make`.
import type { Note } from "#domain/Note"
import { NoteEditor } from "../fixtures/notes/components/NoteEditor.ts"

const scratchpad: Note = { id: "scratchpad", title: "Scratchpad", body: "" }

// `mount` returns a Layer, and the tree stays mounted while that Layer is
// built. The component's requirements become the Layer's, so this doesn't
// compile until each one is provided.
//
// `NoteEditor` already provides its domain Layers (`SaveNote` and `Notes`)
// with `Component.provide`. What is left is platform: the HTTP client here,
// and the Router or a logger in a larger app. Never provide domain Layers in
// an entry module. The server entry and a whole-app test swap these platform
// Layers, such as a fake HTTP client, and keep the app's own wiring.
//
// `Layer.suspend` reads `document` when the Layer is built rather than when
// the module is imported, so a test or another entry can import `Main`.
export const Main = Layer.suspend(() =>
  BrowserHost.mount(
    NoteEditor,
    { note: scratchpad },
    document.getElementById("app")!
  )
).pipe(Layer.provide(FetchHttpClient.layer))

// Launching the Layer mounts the editor and keeps it mounted. Use
// `BrowserHost.mountEffect` instead when the caller needs the root, to read
// its Model or call `setProps`.
Layer.launch(Main).pipe(Effect.runFork)
