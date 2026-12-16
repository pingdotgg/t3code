/**
 * @title Markdown pages with component islands
 *
 * Render Markdown compiled by the `MarkdownVite` plugin, with components as
 * islands.
 */
// Types `*.md` imports. Adding "effect/ui/html/MarkdownContent" to
// `compilerOptions.types` does the same for the whole project.
/// <reference types="effect/ui/html/MarkdownContent" />
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component } from "effect/ui"
import { Html, Markdown } from "effect/ui/html"
// The default export is the encoded document, plain JSON. `frontmatter` holds
// the fields the plugin checked, or `undefined` when the file has none.
import guide, { frontmatter } from "../fixtures/guides/getting-started.md"
import { ActivityLog } from "../fixtures/notes/components/ActivityLog.ts"
import { NoteActivity } from "../fixtures/notes/components/NoteActivity.ts"
// The vocabulary and the plugin config: `fixtures/guides.ts` and
// `fixtures/vite.config.ts`.
import { GuideIslands } from "./fixtures/guides.ts"

export const GuidePageNoDeps = Html.component({
  name: "GuidePage",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.article(
      h.h1(frontmatter?.title ?? "Guide"),
      // `decodeDocument` caches per module, so calling it in `view` is cheap.
      Markdown.view(h, Markdown.decodeDocument(guide), {
        // Override only the nodes that need app markup. The rest keep their
        // unstyled semantic elements.
        views: {
          CodeBlock: (h, { language, value }) =>
            h.pre
              .attr("data-language", language._tag === "Some" ? language.value : "text")
              .children(h.code.children(value))
        },
        // `islandsFor` requires a view for every island in the vocabulary and
        // hands each one its attributes decoded through the island's Schema.
        islands: Markdown.islandsFor(GuideIslands, {
          // A container island (`:::`) gets its rendered Markdown as `content`.
          Callout: (h, { tone }, content) => h.aside.attr("data-tone", tone).children(content),
          // Islands are ordinary children: they keep their own state and their
          // requirements surface on this page. `occurrence` counts earlier
          // islands of this name, which keeps two of them apart by key.
          NoteActivity: (h, { note }, _content, occurrence) =>
            NoteActivity.render(h, {
              key: `activity-${occurrence}`,
              props: { noteId: note },
              fallback: (result) => h.p(AsyncResult.isInitial(result) ? "Loading activity…" : "No activity.")
            })
        })
      })
    )
})

// The island's feature is a requirement like any child's. Provide it as usual.
export const GuidePage = GuidePageNoDeps.pipe(
  Component.provide(NoteActivity.toLayer(ActivityLog))
)

// Markdown only known at runtime, such as a note's body, goes through the same
// parser with `MarkdownParser.parseMarkdown(body, { islands: GuideIslands })`
// on the server or in the browser. It throws a `ParseError`, so wrap it in
// `Effect.try` where users write the source.
//
// To render supported Markdown even when the source contains unsupported syntax,
// use `MarkdownParser.parseMarkdownLenient(answer, { islands: {} })`. It returns
// `document`, `frontmatter` and line diagnostics in `problems`, recovering unsupported
// syntax as text. Invalid option schemas still throw.
