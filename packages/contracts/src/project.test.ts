import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";

import {
  ProjectFaviconPath,
  ProjectReadFileInput,
  ProjectSearchEntriesInput,
  ProjectWriteFileInput,
  ReceivedProjectIcon,
} from "./project.ts";

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);
const decodeReadFileInput = Schema.decodeEffect(ProjectReadFileInput);
const decodeWriteFileInput = Schema.decodeEffect(ProjectWriteFileInput);
const decodeSearchEntriesInput = Schema.decodeEffect(ProjectSearchEntriesInput);

effectIt.effect("project favicon paths accept only supported image files", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath("brand/icon.svg"), "brand/icon.svg");
    assert.strictEqual(
      yield* decodeFaviconPath("Resources/AppIcon.icns"),
      "Resources/AppIcon.icns",
    );
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath(".env")))._tag, "Failure");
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

effectIt.effect("workspace file and search inputs keep edge whitespace in cwd", () =>
  Effect.gen(function* () {
    const cwd = "/tmp/docs ";
    const read = yield* decodeReadFileInput({
      cwd,
      relativePath: "a.md",
    });
    const write = yield* decodeWriteFileInput({
      cwd,
      relativePath: "a.md",
      contents: "",
    });
    const search = yield* decodeSearchEntriesInput({
      cwd,
      query: "a",
      limit: 1,
    });
    assert.deepStrictEqual([read.cwd, write.cwd, search.cwd], [cwd, cwd, cwd]);
    const blank = decodeReadFileInput({ cwd: "  ", relativePath: "a" });
    assert.strictEqual((yield* Effect.exit(blank))._tag, "Failure");
  }),
);
