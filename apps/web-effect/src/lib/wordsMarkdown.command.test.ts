import { ThreadId } from "@t3tools/contracts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadApiFixtures from "../services/ThreadApi.test-fixtures.ts";
import { extractFenceTitle, ResolveMarkdownImages, wordsRenderOptions } from "./wordsMarkdown.ts";

const threadId = ThreadId.make("thread-1");
// The memory clock starts at 0, so the shown URLs have this long left.
const LATER = 60 * 60_000;

layer(
  ResolveMarkdownImages.layer.pipe(
    Layer.provideMerge(
      ThreadApiFixtures.makeMemory({
        mediaFiles: {
          "/repo/shot.png": {
            url: "/api/assets/a/shot.png",
            imageDimensions: { width: 1200, height: 800 },
          },
          "/repo/logo.svg": { url: "/api/assets/b/logo.svg" },
        },
        mediaFileMints: {
          "/repo/rewritten.png": [
            { url: "/api/assets/c2/rewritten.png", fileRevision: "v2", expiresAt: LATER },
          ],
          "/repo/same.png": [
            { url: "/api/assets/d2/same.png", fileRevision: "v1", expiresAt: LATER },
          ],
        },
      }),
    ),
  ),
)("ResolveMarkdownImages", (it) => {
  it.effect("carries the size the server read with each host image's URL, as apps/web", () =>
    Effect.gen(function* () {
      const resolved = yield* ResolveMarkdownImages.make({
        threadId,
        requests: [
          { path: "/repo/shot.png", hostOnly: false },
          { path: "/repo/logo.svg", hostOnly: true },
          { path: "/repo/missing.png", hostOnly: false },
        ],
      }).effect;
      assert.deepStrictEqual(resolved, {
        _tag: "ResolvedImages",
        images: {
          "/repo/shot.png": { url: "/api/assets/a/shot.png", width: 1200, height: 800 },
          "/repo/logo.svg": { url: "/api/assets/b/logo.svg" },
          "/repo/missing.png": { url: null },
        },
      });
    }),
  );

  it.effect(
    "a re-mint keeps the shown URL of a file whose revision is unchanged, and takes a rewritten file's, as apps/web",
    () =>
      Effect.gen(function* () {
        const resolved = yield* ResolveMarkdownImages.make({
          threadId,
          requests: [
            { path: "/repo/rewritten.png", hostOnly: false },
            { path: "/repo/same.png", hostOnly: false },
          ],
          shown: {
            "/repo/rewritten.png": {
              url: "/api/assets/c1/rewritten.png",
              fileRevision: "v1",
              expiresAt: LATER,
            },
            "/repo/same.png": {
              url: "/api/assets/d1/same.png",
              fileRevision: "v1",
              expiresAt: LATER,
            },
          },
        }).effect;
        assert.deepStrictEqual(resolved, {
          _tag: "ResolvedImages",
          images: {
            "/repo/rewritten.png": {
              url: "/api/assets/c2/rewritten.png",
              fileRevision: "v2",
              expiresAt: LATER,
            },
            "/repo/same.png": {
              url: "/api/assets/d1/same.png",
              fileRevision: "v1",
              expiresAt: LATER,
            },
          },
        });
      }),
  );
});

it("keeps math as source in a sent message, as apps/web", () => {
  assert.isFalse(wordsRenderOptions(false, true).math);
  assert.isTrue(wordsRenderOptions(false, false).math);
});

it("passes Words the options apps/web's wordsHast does", () => {
  const shared = {
    autolinkBoundaries: true,
    cjk: true,
    windowsPaths: true,
    codeMeta: true,
    directives: ["codex-file-citation", "codex-followup", "artifact-template"],
  };
  assert.deepStrictEqual(wordsRenderOptions(false, false), {
    math: true,
    texDelimiters: true,
    ...shared,
  });
  assert.deepStrictEqual(wordsRenderOptions(true, true), {
    math: false,
    texDelimiters: false,
    ...shared,
    sourcePositions: true,
    escapeHtml: true,
    singleTilde: false,
    leadingWhitespace: true,
  });
});

it.each([
  ['title="src/a.ts"', "src/a.ts"],
  ["app.py", "app.py"],
  ["{1-3}", null],
  ['title="   " app.ts', "app.ts"],
  ["title=' ' file=src/main.ts", "src/main.ts"],
  ['title="" app.ts', "app.ts"],
  ['title="My file"', "My file"],
])("a fence's info %j titles its code block %j, as apps/web (#56009)", (meta, title) => {
  assert.strictEqual(extractFenceTitle(meta), title);
});
