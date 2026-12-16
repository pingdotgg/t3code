/**
 * @title Choosing and reading files
 *
 * Choose files with an input or a picker shortcut, and read them in a
 * cancellable Command.
 */
import { Effect, Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html, HtmlFiles, HtmlSubscription } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"

// A `File` isn't plain data, so it never goes in the Model, which must
// encode into page state and history. A message carries it to `update`,
// which hands it to a Command. The Model keeps the plain facts.
export const ImportModel = UiSchema.TaggedEnum({
  Idle: {},
  Reading: { name: Schema.String },
  Imported: { title: Schema.String, body: Schema.String },
  Failed: { name: Schema.String }
})

// Type a file with `Schema.instanceOf(File)`. `Schema.File` would encode
// its bytes wherever the message or args are logged.
const Files = Schema.Array(Schema.instanceOf(File))

export const ImportMessage = UiSchema.TaggedEnum({
  ChoseFiles: { files: Files },
  PressedOpen: {},
  ClickedCancel: {},
  ReadNote: { title: Schema.String, body: Schema.String },
  FailedRead: { name: Schema.String }
})

// `readAsText` reads the file's stream, so interrupting the Command stops
// the browser reading it. `mode: "switch"` interrupts a read still running
// when the user picks another file.
export const ReadNote = Command.make(
  "notes/ReadNote",
  { args: { file: Schema.instanceOf(File) }, mode: "switch" },
  ({ file }) =>
    HtmlFiles.readAsText(file).pipe(Effect.match({
      onSuccess: (body) => ImportMessage.ReadNote({ title: file.name.replace(/\.md$/, ""), body }),
      onFailure: () => ImportMessage.FailedRead({ name: file.name })
    }))
)

export const NoteImport = Html.component({
  name: "NoteImport",
  model: ImportModel,
  message: ImportMessage
}).make({
  init: () => ImportModel.Idle(),
  update: {
    ChoseFiles: ($, { files: [file] }) =>
      file === undefined ? $.model : $.set(ImportModel.Reading({ name: file.name })).run(ReadNote.make({ file })),
    // `pick` opens a picker without an input in the view. The browser
    // only allows it during a user action, and a Command issued from a key
    // press runs within it.
    PressedOpen: ($) => $.run(HtmlFiles.pick(({ files }) => ImportMessage.ChoseFiles({ files }), { accept: [".md"] })),
    ClickedCancel: ($) => $.set(ImportModel.Idle()).run(Command.interrupt(ReadNote)),
    ReadNote: (_, note) => ImportModel.Imported(note),
    FailedRead: (_, { name }) => ImportModel.Failed({ name })
  },
  view: (h, model) =>
    h.section(
      // A label around a visually hidden file input is the "Choose file"
      // button: the browser opens the picker, and the label names the input.
      // `.value("")` empties the input after each choice, so choosing the
      // same file again reports it again.
      h.label(
        "Import a Markdown file",
        h.input.attrs({ type: "file", accept: ".md" }).class("visually-hidden").value("")
          .on("change", ({ files }) => ImportMessage.ChoseFiles({ files }))
      ),
      ImportModel.match(model, {
        Idle: () => null,
        Reading: ({ name }) =>
          h.p(`Reading ${name}…`, h.button.on("click", ImportMessage.ClickedCancel()).children("Cancel")),
        Imported: ({ title }) => h.p(`Imported "${title}".`),
        Failed: ({ name }) => h.p.attr("role", "alert").children(`Couldn't read ${name}.`)
      })
    ),
  subscriptions: () => [
    HtmlSubscription.shortcuts([{ key: "o", mod: true, message: ImportMessage.PressedOpen(), whileTyping: true }])
  ]
})

const file = new File(["# Ideas"], "ideas.md", { type: "text/markdown" })

// `HtmlFiles.Pick` is the picker's Command, so a story resolves it with
// what the user chose, like any other Command.
export const pickedThenCancelled = Effect.gen(function*() {
  const s = yield* Story.make(NoteImport, {})
  s.send(ImportMessage.PressedOpen())
    .resolve(HtmlFiles.Pick, { opened: true, files: [file] })
    .expectExact(ReadNote.make({ file }))
    .send(ImportMessage.ClickedCancel())
  return s.interrupted.map((command) => command.name) // ["notes/ReadNote"]
})

// In a scene, `change` with `files` is the user choosing them in the input.
export const choseInInput = Effect.gen(function*() {
  const s = yield* HtmlScene.make(NoteImport, {})
  s.change(HtmlLocator.label("Import a Markdown file"), { files: [file] })
    .resolve(ReadNote, ImportMessage.ReadNote({ title: "ideas", body: "# Ideas" }))
    .expect(Locator.text(`Imported "ideas".`)).toExist()
})
