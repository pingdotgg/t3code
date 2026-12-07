import { assert, it } from "@effect/vitest";

import { upstreamUrl } from "./LinkedViews.ts";

it("maps a path below the view's token onto the upstream", () => {
  assert.strictEqual(upstreamUrl("http://127.0.0.1:7070", "/", ""), "http://127.0.0.1:7070/");
  assert.strictEqual(
    upstreamUrl("http://127.0.0.1:7070/ui", "/app.js", "?v=2"),
    "http://127.0.0.1:7070/ui/app.js?v=2",
  );
});

it("refuses a path that would leave the upstream", () => {
  assert.isUndefined(upstreamUrl("http://127.0.0.1:7070/ui/", "/../admin", ""));
  // A scheme-relative path is read as a path below the upstream, never as another host.
  assert.strictEqual(
    upstreamUrl("http://127.0.0.1:7070/ui/", "//evil.example/x", ""),
    "http://127.0.0.1:7070/ui/evil.example/x",
  );
  assert.isUndefined(upstreamUrl("http://127.0.0.1:7070/ui/", "/%2e%2e/admin", ""));
});
