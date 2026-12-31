/**
 * @title Testing the whole app: a Play and server rendering
 *
 * Test the whole app with `Router.memory` and a fake HTTP client, and
 * hydration with `ssr`.
 */
// @vitest-environment happy-dom
import type { Note } from "#domain/Note"
import { assert, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { Router } from "effect/ui"
import { HtmlLocator, HtmlPlay, ssr } from "effect/ui/html/testing"
import { TestHost } from "effect/ui/testing"
import { App } from "../fixtures/App.ts"
import { AppRoute } from "../fixtures/routes.ts"
import { NotesHttpFake } from "./fixtures/NotesHttpFake.ts"

const note: Note = { id: "n1", title: "Shopping", body: "Milk" }
const body = HtmlLocator.role("textbox", { name: "Body" })

// The test provides what an entry module provides, and nothing else: the
// Router and the HTTP client. Each component keeps its own domain Layers.
// `Router.memory` is the Router for tests, starting at a URL.
const AppTest = Layer.mergeAll(
  Router.memory({
    routes: AppRoute,
    url: AppRoute.Note.href({ params: { id: note.id } })
  }),
  NotesHttpFake([note])
).pipe(Layer.provideMerge(TestHost.layer()))

layer(AppTest, { buildPerTest: true })("App", (it) => {
  it.effect("loads a note, saves an edit and shows the notice", () =>
    Effect.gen(function*() {
      // `Router.props` reads the root's `{ route }` from the Router.
      const play = yield* HtmlPlay.make(App, Router.props(AppRoute))
      // The root's title template around the title NotePage read from its query.
      assert.strictEqual(play.root.head().title, "Shopping · Notes")

      // NoteEditor's textarea, three components down. The save goes through
      // the real `SaveNote` and `Notes.layerHttp` to the fake API, and the
      // editor's `Saved` event reaches NotePage, which shows the notice.
      yield* play.type(body, "Oat milk")
      yield* play.click("Save")
      yield* play.expect(HtmlLocator.role("status")).toHaveText("Saved")

      // The Collapsible's own button hides the editor.
      yield* play.click("Hide")
      yield* play.expect(body).toBeAbsent()
    }))

  it.effect("hydrates what the server rendered", () =>
    Effect.gen(function*() {
      // `ssr` renders on the server and hydrates in a fresh document, which
      // is why this file asks for the happy-dom environment above. It fails
      // with `SsrError` when the two sides disagree, so a passing call is
      // the main assertion.
      const result = yield* ssr(App, Router.props(AppRoute))
      assert.include(result.html, "Milk")
      // The paths of the instances that adopted the server's state. The
      // editor sits in the Collapsible's `body` slot, under its path.
      assert.include(
        result.adopted,
        "/App/NotePage[/notes/n1]/Collapsible[note]/[body]/NoteEditor[n1]"
      )
    }))
})
