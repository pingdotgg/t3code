import { assert, it } from "@effect/vitest";

import {
  decodeMarkdownFragmentId,
  headingIds,
  legacyMarkdownFragmentId,
  renderedMarkdownFragmentId,
} from "./fragments.ts";

it("gives headings GitHub's slugs, numbered past repeats and ids already taken, as apps/web", () => {
  assert.deepStrictEqual(
    headingIds(
      [
        "Hello, World!",
        "Hello World",
        "hello world",
        "Café & “Crème”",
        "???",
        "  Step 2: run_it  ",
      ],
      new Set(["user-content-hello-world-1"]),
    ),
    [
      "user-content-hello-world",
      "user-content-hello-world-2",
      "user-content-hello-world-3",
      "user-content-café--crème",
      null,
      "user-content-step-2-run_it",
    ],
  );
});

it("reads a fragment without the sanitizer prefixes it or its target may carry", () => {
  const normalize = (href: string) => legacyMarkdownFragmentId(decodeMarkdownFragmentId(href));
  assert.strictEqual(normalize("#hello-world"), "hello-world");
  assert.strictEqual(normalize("#user-content-hello-world"), "hello-world");
  assert.strictEqual(legacyMarkdownFragmentId("user-content-user-content-fn-1"), "fn-1");
  assert.strictEqual(normalize("#caf%C3%A9"), "café");
  // A malformed escape is kept as written.
  assert.strictEqual(normalize("#100%"), "100%");
});

it("keeps a heading's own User Content words in its drawn id, as apps/web (#56562)", () => {
  assert.strictEqual(
    renderedMarkdownFragmentId("user-content-user-content-policy"),
    "user-content-policy",
  );
  assert.strictEqual(
    renderedMarkdownFragmentId("user-content-user-content-fn-1"),
    "user-content-fn-1",
  );
  assert.strictEqual(renderedMarkdownFragmentId("intro"), "intro");
});
