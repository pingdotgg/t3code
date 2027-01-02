import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";

import {
  ProjectFaviconPath,
  ProjectListIgnoredFilesInput,
  ProjectReadFileInput,
  ProjectSearchContentsInput,
  ProjectSearchEntriesInput,
  ProjectWriteFileInput,
  ReceivedProjectIcon,
} from "./project.ts";

effectIt("file and search requests keep the exact folder listed by the client", () => {
  const cwd = "/workspace/subrepo ";
  const file = { cwd, relativePath: "shared.txt" };
  const search = { cwd, query: "shared", limit: 10 };
  for (const [schema, input] of [
    [ProjectReadFileInput, file],
    [ProjectWriteFileInput, { ...file, contents: "edited" }],
    [ProjectSearchEntriesInput, search],
    [
      ProjectSearchContentsInput,
      { ...search, caseSensitive: false, wholeWord: false, useRegex: false },
    ],
    [ProjectListIgnoredFilesInput, { cwd }],
  ] as const) {
    const codec = Schema.toCodecJson(schema);
    const wire = Schema.encodeSync(codec)(input);
    assert.strictEqual(Schema.decodeSync(codec)(wire).cwd, cwd);
    assert.throws(() => Schema.decodeSync(codec)({ ...input, cwd: "   " }));
  }
});

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);

effectIt.effect("project favicon paths accept only supported image files", () =>
  Effect.gen(function* () {
    for (const filePath of [
      "brand/icon.apng",
      "brand/icon.avif",
      "brand/icon.bmp",
      "brand/ICON.BMP",
      "brand/icon.gif",
      "brand/icon.heic",
      "brand/icon.heif",
      "Resources/AppIcon.icns",
      "brand/icon.ico",
      "brand/icon.jfif",
      "brand/icon.jpeg",
      "brand/icon.jpg",
      "brand/icon.png",
      "brand/icon.svg",
      "brand/icon.tif",
      "brand/icon.tiff",
      "brand/ICON.TIFF",
      "brand/icon.webp",
    ]) {
      assert.strictEqual(yield* decodeFaviconPath(filePath), filePath);
    }
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath(".env")))._tag, "Failure");
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath("brand/icon.bmp ")))._tag, "Failure");
  }),
);

effectIt.effect("project favicon paths keep edge whitespace in file names", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath(" logo.png"), " logo.png");
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath("   ")))._tag, "Failure");
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      faviconPath: " logo.png",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(shell.faviconPath, " logo.png");
  }),
);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);

effectIt.effect("an icon kind from a newer server shows the default icon", () =>
  Effect.gen(function* () {
    assert.isNull(yield* decodeReceivedIcon({ kind: "image", url: "https://example.com/a.png" }));
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      projectIcon: { kind: "image", url: "https://example.com/a.png" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.isNull(shell.projectIcon);
    const broken = yield* Effect.exit(decodeReceivedIcon({ kind: "emoji" }));
    assert.strictEqual(broken._tag, "Failure");
  }),
);
