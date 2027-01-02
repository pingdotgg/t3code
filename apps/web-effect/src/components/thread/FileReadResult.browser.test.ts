import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect as expectElement } from "vite-plus/test";

import { messagesFor } from "../../i18n/messages.ts";
import {
  DIFF_THEMES,
  diffThemesFor,
  loadDiffs,
  PREFERRED_HIGHLIGHTER,
} from "../../lib/pierreDiff.ts";

import { FileReadResult } from "./FileReadResult.ts";

const path = "/repo/src/values.ts";
const content = "const a = 1;\n\nconst b = 2;\n\n\nexport { a, b };";

const Host = Html.component({
  name: "FileReadResultHost",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    FileReadResult(h, messagesFor("en"), {
      excerpt: { path, startLine: 1, lines: content.split("\n") },
      workspaceRoot: "/repo",
      appearance: "light",
    }),
});

it.live("copying a file read keeps its blank lines once it is coloured, as apps/web (#67636)", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    // Pierre and its grammar load lazily, as long as the page takes to fetch them; colouring
    // follows within a few frames of that shared highlighter.
    const diffs = yield* loadDiffs;
    yield* Effect.promise(() =>
      diffs.getSharedHighlighter({
        themes: [DIFF_THEMES.dark, DIFF_THEMES.light, diffThemesFor(diffs, "light").name],
        langs: [diffs.getFiletypeFromFileName(path)],
        preferredHighlighter: PREFERRED_HIGHLIGHTER,
      }),
    );
    yield* Layer.build(BrowserHost.mount(Host, {}, container));
    const region = container.querySelector<HTMLElement>('[role="region"]');
    expect(region).not.toBeNull();
    yield* Effect.promise(() =>
      expectElement.poll(() => region?.querySelector("[data-file-read-line] span")).not.toBeNull(),
    );
    // Copy takes the selection's text, which must keep the file's blank lines.
    const selection = document.getSelection()!;
    selection.selectAllChildren(region!);
    expect(selection.toString()).toBe(content);
    selection.removeAllRanges();
  }),
);
