import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { CHANGES_HEADER, NO_CHANGE, diffTrees, makeTreeBaselines } from "./TreeBaselines.ts";

// Unchanged lines make the whole tree longer than its diff, as on real pages.
const folders = [
  '  - navigation "Folders" [ref=e2]',
  ...Array.from({ length: 12 }, (_, index) => `    - link "Folder ${index}" [ref=e${100 + index}]`),
];

const before = [
  '- RootWebArea "Inbox" [ref=e1]',
  ...folders,
  '  - textbox "Search" [ref=e4]',
  '  - button "Compose" [ref=e5]',
  '  - list "Messages" [ref=e6]',
  '    - listitem "Lunch?" [ref=e7]',
  '    - listitem "Invoice" [ref=e8]',
].join("\n");

const after = [
  '- RootWebArea "Inbox" [ref=e1]',
  ...folders,
  '  - textbox "Search" value="invoice" focused [ref=e4]',
  '  - button "Compose" [ref=e5]',
  '  - dialog "New message" [ref=e20]',
  '    - textbox "To" [ref=e21]',
  '    - button "Send" [ref=e22]',
].join("\n");

describe("diffTrees", () => {
  it("lists removed subtrees by their root, added subtrees in shape, and changed lines", () => {
    expect(diffTrees(before, after)).toBe(
      [
        '- list "Messages" [ref=e6] (and 2 inside)',
        '~ textbox "Search" value="invoice" focused [ref=e4]',
        '+ dialog "New message" [ref=e20]',
        '+   textbox "To" [ref=e21]',
        '+   button "Send" [ref=e22]',
      ].join("\n"),
    );
    expect(diffTrees(before, before)).toBe("");
  });
});

describe("makeTreeBaselines", () => {
  const read = (
    reader: string,
    tree: string,
    extra: { document?: string; full?: boolean } = {},
  ) => ({
    reader,
    target: "profile\u000012",
    document: extra.document ?? "doc-1",
    tree,
    full: extra.full,
  });

  it.effect("gives each reader its own first full read and its own diffs", () =>
    Effect.gen(function* () {
      const trees = makeTreeBaselines();
      expect((yield* trees.read(read("thread-a", before))).tree).toBe(before);
      expect((yield* trees.read(read("thread-a", after))).tree).toBe(
        `${CHANGES_HEADER}\n${diffTrees(before, after)}`,
      );
      // Another thread never saw the tab, so it starts from the whole tree.
      expect((yield* trees.read(read("thread-b", after))).tree).toBe(after);
      expect((yield* trees.read(read("thread-b", after))).tree).toBe(NO_CHANGE);
      expect((yield* trees.read(read("thread-a", after))).tree).toBe(NO_CHANGE);
    }),
  );

  it.effect("starts over after navigation, on request, and once the tab is gone", () =>
    Effect.gen(function* () {
      const trees = makeTreeBaselines();
      yield* trees.read(read("thread-a", before));
      expect((yield* trees.read(read("thread-a", after, { document: "doc-2" }))).tree).toBe(after);
      expect((yield* trees.read(read("thread-a", after, { full: true }))).tree).toBe(after);
      yield* trees.forgetTarget("profile\u000012");
      expect((yield* trees.read(read("thread-a", after))).tree).toBe(after);
    }),
  );
});
