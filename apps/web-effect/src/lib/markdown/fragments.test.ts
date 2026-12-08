import { assert, it } from "@effect/vitest";

import { headingIds, normalizeMarkdownFragmentId } from "./fragments.ts";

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
  assert.strictEqual(normalizeMarkdownFragmentId("#hello-world"), "hello-world");
  assert.strictEqual(normalizeMarkdownFragmentId("#user-content-hello-world"), "hello-world");
  assert.strictEqual(normalizeMarkdownFragmentId("user-content-user-content-fn-1"), "fn-1");
  assert.strictEqual(normalizeMarkdownFragmentId("#caf%C3%A9"), "café");
  // A malformed escape is kept as written.
  assert.strictEqual(normalizeMarkdownFragmentId("#100%"), "100%");
});
