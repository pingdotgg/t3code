/**
 * @title Reading a Play's message log and replaying it
 *
 * Read a Play's timeline, check every render timing, and replay with
 * `Story.fromLog`.
 */
import type { Note } from "#domain/Note"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { Router } from "effect/ui"
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing"
import { Story, TestHost } from "effect/ui/testing"
import { App } from "../fixtures/App.ts"
import { NoteEditor } from "../fixtures/notes/components/NoteEditor.ts"
import { AppRoute } from "../fixtures/routes.ts"
import { NotesHttpFake } from "./fixtures/NotesHttpFake.ts"

const note: Note = { id: "n1", title: "Shopping", body: "Milk" }

// `play.root.log()` is every entry the runtime logged for the tree: the
// facts that reached it from outside (a DOM event, a Command result, a query
// result) and, under each, what the tree did about it. When a Play fails,
// print `TestHost.formatTimeline(log)` to see what happened in order.
//
// A browser renders whenever it gets to it. `TestHost.layer({ flush })`
// moves the render among the test scheduler's tasks, so a test can check that
// its outcome doesn't depend on that timing. Setting `EFFECT_UI_TEST_FLUSH`
// does the same for a whole suite with no change to its tests.
const session = (flush: TestHost.Flush) =>
  Effect.gen(function*() {
    const play = yield* HtmlPlay.make(App, Router.props(AppRoute))
    yield* play.type(HtmlLocator.role("textbox", { name: "Body" }), "Oat milk")
    yield* TestClock.adjust("2 seconds")
    yield* play.expect(HtmlLocator.role("status")).toHaveText("Saved")
    const log = play.root.log()
    // Entry numbers follow the order entries were logged in, which the
    // render timing changes. Nothing else in the timeline should.
    return { log, timeline: TestHost.formatTimeline(log).replace(/#\d+/g, "#") }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        Router.memory({
          routes: AppRoute,
          url: AppRoute.Note.href({ params: { id: note.id } })
        }),
        NotesHttpFake([note])
      ).pipe(Layer.provideMerge(TestHost.layer({ flush })))
    )
  )

describe("App timeline", () => {
  it.effect("is the same whenever the render runs", () =>
    Effect.gen(function*() {
      const { timeline } = yield* session("queued")
      // The keystroke is a fact, logged as an `Update` from a DOM input.
      assert.match(timeline, /^# \S+ Update \S+ \(dom input\)/m)
      for (const flush of ["first", "last", { seed: 1 }] as const) {
        assert.strictEqual((yield* session(flush)).timeline, timeline)
      }
    }))

  it.effect("replays the editor's messages through its update", () =>
    Effect.gen(function*() {
      const { log } = yield* session("last")
      // `Story.fromLog` re-runs one instance's messages purely, with the
      // props and query results the log recorded, and reports the first
      // Model, Command or event that differs. A divergence means `update`
      // read something outside its arguments. A log saved from a bug report
      // replays the same way.
      const replay = Story.fromLog(NoteEditor, log)
      assert.isUndefined(replay.divergence)
      assert.strictEqual(replay.model.saved, "Oat milk")
    }))

  // Initial-render watch fetches have `causedBy === log[0].seq` (SessionStarted).
  // Check other cold watch fetches against the page's expected dependent reads;
  // `watcher` identifies the component, but the log cannot prove a dependency.
  // After Router.prefetch, check the navigation's log for cold watch fetches
  // to find reads that still started without a cached success.
  it.effect("starts no cold watch fetch behind another query on initial load", () =>
    Effect.gen(function*() {
      const { log } = yield* session("queued")
      const start = log[0]!.seq
      const late = log.filter((entry) =>
        entry._tag === "FetchStarted" && entry.trigger === "watch" &&
        entry.empty && entry.causedBy !== start
      )
      assert.deepStrictEqual(late, [])
    }))
})
