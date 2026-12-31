/**
 * @title Downloading a file the app makes
 *
 * Download a file the app makes with `HtmlFiles.download`, checked with
 * `TestFiles`.
 */
import { Note } from "#domain/Note"
import { Effect, Layer, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html, HtmlFiles } from "effect/ui/html"
import { TestFiles } from "effect/ui/html/testing"
import { TestHost } from "effect/ui/testing"

// Build the file inside the Command from plain args, not in `update`: a
// story then matches the args by value. The args are logged like any
// message, so a field that mustn't be logged needs `Schema.Redacted`.
// The browser never says whether the user saved the file, so there is no
// success message to send.
export const ExportNote = Command.make(
  "notes/ExportNote",
  { args: { note: Note } },
  ({ note }) =>
    HtmlFiles.download(
      new File([`# ${note.title}\n\n${note.body}`], `${note.title}.md`, { type: "text/markdown" })
    ).pipe(Effect.as(Component.noop))
)

export const ExportButtonMessage = UiSchema.TaggedEnum({ ClickedExport: {} })

export const ExportButton = Html.component({
  name: "ExportButton",
  props: Schema.Struct({ note: Note }),
  model: Schema.Struct({}),
  message: ExportButtonMessage
}).make({
  init: () => ({}),
  update: { ClickedExport: ($) => $.run(ExportNote.make({ note: $.props.note })) },
  view: (h) => h.button.on("click", ExportButtonMessage.ClickedExport()).children("Export as Markdown")
})

// A story only sees that `ExportNote` was issued. To check the file
// itself, mount with `TestFiles.layer`, which records each download. Without
// it, `TestHost` has no document and a download does nothing.
export const exported = Effect.gen(function*() {
  const note = { id: "n1", title: "Ideas", body: "Ship it." }
  const root = yield* TestHost.mount(ExportButton, { note })
  root.send(ExportButtonMessage.ClickedExport())
  yield* TestHost.settle
  const [file] = yield* TestFiles.downloads
  return [file.name, yield* HtmlFiles.readAsText(file)] // ["Ideas.md", "# Ideas\n\nShip it."]
}).pipe(Effect.provide(Layer.merge(TestHost.layer(), TestFiles.layer)))
