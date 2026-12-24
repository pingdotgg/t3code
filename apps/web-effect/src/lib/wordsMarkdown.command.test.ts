import {
  type AssetCreateUrlInput,
  type AssetCreateUrlResult,
  AssetWorkspaceAssetNotFoundError,
} from "@t3tools/contracts/assets";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makePlayApp } from "../../testkit/PlayApp.ts";
import * as Story from "effect/ui/testing/Story";

import { I18n } from "../i18n/I18n.ts";
import { CopyFile } from "./copyFile.ts";
import { DesktopCopyFile } from "./desktop.ts";
import { Toast } from "../ui/index.ts";
import {
  ChatMarkdown,
  ChatMarkdownEvents,
  ChatMarkdownMessage,
  extractFenceTitle,
  ResolveMarkdownImages,
} from "./wordsMarkdown.ts";

const threadId = ThreadId.make("thread-1");
// A Play's clock starts at 2026-01-01T00:00:00Z, so the shown URLs have an hour left.
const LATER = Date.UTC(2026, 0, 1, 1);

// The host's media files, and the mints a changed file returns one after another, as the
// environment's asset URLs answer them.
type Mint = Omit<AssetCreateUrlResult, "expiresAt"> & { readonly expiresAt?: number };
const mediaFiles: Readonly<Record<string, Mint>> = {
  "/repo/shot.png": {
    relativeUrl: "/api/assets/a/shot.png",
    imageDimensions: { width: 1200, height: 800 },
  },
  "/repo/logo.svg": { relativeUrl: "/api/assets/b/logo.svg" },
};
const mediaFileMints: Readonly<Record<string, ReadonlyArray<Mint>>> = {
  "/repo/rewritten.png": [
    { relativeUrl: "/api/assets/c2/rewritten.png", fileRevision: "v2", expiresAt: LATER },
  ],
  "/repo/same.png": [
    { relativeUrl: "/api/assets/d2/same.png", fileRevision: "v1", expiresAt: LATER },
  ],
};
const mintCounts = new Map<string, number>();
const assetUrls = (resource: AssetCreateUrlInput["resource"]) => {
  const path = resource._tag === "media-file" ? resource.path : "";
  const mints = mediaFileMints[path];
  if (mints !== undefined) {
    const count = mintCounts.get(path) ?? 0;
    mintCounts.set(path, count + 1);
    const mint = mints[Math.min(count, mints.length - 1)];
    if (mint !== undefined) return Effect.succeed({ expiresAt: LATER, ...mint });
  }
  const file = mediaFiles[path];
  return file === undefined
    ? Effect.fail(new AssetWorkspaceAssetNotFoundError({ resource }))
    : Effect.succeed({ expiresAt: LATER, ...file });
};

layer(
  ResolveMarkdownImages.layer.pipe(
    Layer.provideMerge(
      makePlayApp({
        primary: {
          answers: { [WS_METHODS.assetsCreateUrl]: ({ resource }) => assetUrls(resource) },
        },
      }),
    ),
  ),
)("ResolveMarkdownImages", (it) => {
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

it.each([
  ["~/.zshrc", "~/.zshrc"],
  ["~/.config/app/settings.json", "~/.config/app/settings.json"],
  [".github/workflows/ci.yml", ".github/workflows/ci.yml"],
])(
  "a fence's info %j titles its code block with a home or dot folder path %j, as apps/web (#62829, #63278)",
  (meta, title) => {
    assert.strictEqual(extractFenceTitle(meta), title);
  },
);

it.each([
  ["(auth)/[slug]/page.tsx", "(auth)/[slug]/page.tsx"],
  ["[[...slug]].tsx", "[[...slug]].tsx"],
  ["+page.svelte", "+page.svelte"],
  ["$postId.tsx", "$postId.tsx"],
  ["(Next.js 15) [Node.js 22] +1.5 $1.5M app/page.tsx", "app/page.tsx"],
])(
  "a fence's info %j titles its code block with a route file %j, as apps/web (#62666)",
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
  })
    .shared(I18n, { locale: "en" })
    .shared(DesktopCopyFile, false);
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

it("Copy file hands the file to desktop and says how it went, as apps/web (#63576)", () => {
  const s = Story.start(ChatMarkdown, {
    markdown: "[Shot](shot.png)",
    theme: "dark",
    className: "t3-words-markdown t3-chat-markdown",
    findText: false,
    cwd: "/repo",
    actions: true,
    threadId: ThreadId.make("t"),
  })
    .shared(I18n, { locale: "en" })
    .shared(DesktopCopyFile, true);
  const copy = () =>
    s
      .send(
        ChatMarkdownMessage.PressedFileChip({ target: previewTarget, gesture: "menu", x: 0, y: 0 }),
      )
      .send(ChatMarkdownMessage.PickedFileAction({ value: "copy-file" }))
      .sent(
        Toast.Owner,
        Toast.add({ id: "file-copy", variant: "loading", title: "Copying file…" }),
      );
  copy()
    .resolve(CopyFile, { _tag: "Copied", name: "shot.png" })
    .sent(
      Toast.Owner,
      Toast.add({
        id: "file-copy",
        variant: "success",
        title: "File copied",
        description: "shot.png",
      }),
    );
  copy()
    .resolve(CopyFile, { _tag: "Failed", failure: "write-failed" })
    .sent(
      Toast.Owner,
      Toast.add({
        id: "file-copy",
        variant: "error",
        title: "Could not copy file",
        description: "The file could not be saved on this computer. Check its free disk space.",
      }),
    );
});
