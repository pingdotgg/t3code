import { ThreadId } from "@t3tools/contracts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Environments from "../services/Environments.ts";
import * as ThreadApi from "../services/ThreadApi.ts";
import { playAppWithThreadApi } from "../../testkit/PlayApp.ts";
import type { MintedAsset } from "../services/ThreadApi.ts";
import { Story } from "effect/ui/testing";

import { I18n } from "../i18n/I18n.ts";
import {
  ChatMarkdown,
  ChatMarkdownEvents,
  ChatMarkdownMessage,
  extractFenceTitle,
  ResolveMarkdownImages,
  wordsRenderOptions,
} from "./wordsMarkdown.ts";

const threadId = ThreadId.make("thread-1");
// A Play's clock starts at 2026-01-01T00:00:00Z, so the shown URLs have an hour left.
const LATER = Date.UTC(2026, 0, 1, 1);

// The host's media files, and the mints a changed file returns one after another.
const mediaFiles: Readonly<
  Record<
    string,
    { readonly url: string; readonly imageDimensions?: { width: number; height: number } }
  >
> = {
  "/repo/shot.png": {
    url: "/api/assets/a/shot.png",
    imageDimensions: { width: 1200, height: 800 },
  },
  "/repo/logo.svg": { url: "/api/assets/b/logo.svg" },
};
const mediaFileMints: Readonly<Record<string, ReadonlyArray<MintedAsset>>> = {
  "/repo/rewritten.png": [
    { url: "/api/assets/c2/rewritten.png", fileRevision: "v2", expiresAt: LATER },
  ],
  "/repo/same.png": [{ url: "/api/assets/d2/same.png", fileRevision: "v1", expiresAt: LATER }],
};
const mintCounts = new Map<string, number>();
const mintedAsset: ThreadApi.ThreadApi["Service"]["mintedAsset"] = (resource) => {
  const path = resource._tag === "media-file" ? resource.path : "";
  const mints = mediaFileMints[path];
  if (mints !== undefined) {
    const count = mintCounts.get(path) ?? 0;
    mintCounts.set(path, count + 1);
    const mint = mints[Math.min(count, mints.length - 1)];
    if (mint !== undefined) return Effect.succeed(mint);
  }
  const file = mediaFiles[path];
  return file === undefined
    ? Effect.fail(new Environments.RpcUnavailableError())
    : Effect.succeed(file);
};

layer(ResolveMarkdownImages.layer.pipe(Layer.provideMerge(playAppWithThreadApi({ mintedAsset }))))(
  "ResolveMarkdownImages",
  (it) => {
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
  },
);

it("keeps math as source in a sent message, as apps/web", () => {
  assert.isFalse(wordsRenderOptions(false, true).math);
  assert.isTrue(wordsRenderOptions(false, false).math);
  // A change request's forge reads `\(…\)` as escaped parentheses, as apps/web.
  assert.isFalse(wordsRenderOptions(false, false, "dollar").texDelimiters);
  assert.isTrue(wordsRenderOptions(false, false, "dollar").math);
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
  ["./src/index.ts", "./src/index.ts"],
  ["../../package.json", "../../package.json"],
  ["/home/me/app/src/index.ts", "/home/me/app/src/index.ts"],
  ["/Users/me/app/package.json {1,3}", "/Users/me/app/package.json"],
  ["... metadata", null],
])("a fence's info %j titles its code block %j, as apps/web (#56009)", (meta, title) => {
  assert.strictEqual(extractFenceTitle(meta), title);
});

it.each([
  ["src/日本語.ts", "src/日本語.ts"],
  ["docs/cafe\u0301.md", "docs/cafe\u0301.md"],
])(
  "a fence titles its code block with the Unicode file name %j, as apps/web (#60787)",
  (meta, title) => {
    assert.strictEqual(extractFenceTitle(meta), title);
  },
);

it.each([
  [".gitignore", ".gitignore"],
  ["./.npmrc {2}", "./.npmrc"],
  [".NET app.cs", "app.cs"],
])(
  "a fence's info %j titles its code block with a dotfile %j, as apps/web (#61162)",
  (meta, title) => {
    assert.strictEqual(extractFenceTitle(meta), title);
  },
);

const previewTarget = {
  anchorId: "chip-1",
  path: "/repo/shot.png",
  targetPath: "/repo/shot.png",
  line: null,
  column: null,
  isDirectory: false,
  relativePath: "shot.png",
  media: "image",
  lookupPath: "shot.png",
} as const;

it("Preview media on a relative link asks its owner to find the file first, as apps/web (#55991)", () => {
  const s = Story.start(ChatMarkdown, {
    markdown: "[Shot](shot.png)",
    theme: "dark",
    className: "t3-words-markdown t3-chat-markdown",
    findText: false,
    cwd: "/repo",
    actions: true,
    threadId: ThreadId.make("t"),
    previewLookup: true,
  }).shared(I18n, { locale: "en" });
  s.send(
    ChatMarkdownMessage.PressedFileChip({ target: previewTarget, gesture: "menu", x: 0, y: 0 }),
  );
  s.send(ChatMarkdownMessage.PickedFileAction({ value: "preview" })).emitted(
    ChatMarkdownEvents.RequestedPreviewMedia({
      path: "/repo/shot.png",
      kind: "image",
      lookupPath: "shot.png",
    }),
  );
  assert.isNull(s.model.fileMenu);
});
