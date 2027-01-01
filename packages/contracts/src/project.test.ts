import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";

import {
  ProjectFaviconPath,
  ProjectListEntriesError,
  ProjectSearchContentsError,
  ProjectSearchEntriesError,
  ReceivedProjectIcon,
} from "./project.ts";

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);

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
const decodeSearchEntriesError = Schema.decodeEffect(ProjectSearchEntriesError);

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

effectIt.effect("project entry errors explain missing and non-directory workspace roots", () =>
  Effect.gen(function* () {
    const missingSearch = new ProjectSearchEntriesError({
      cwd: "~/missing-repo",
      normalizedCwd: "/tmp/missing-repo",
      queryLength: 0,
      limit: 50,
      failure: "workspace_root_not_found",
    });
    assert.strictEqual(
      missingSearch.message,
      "Workspace folder '/tmp/missing-repo' does not exist.",
    );

    const notDirContents = new ProjectSearchContentsError({
      cwd: "/tmp/not-a-dir",
      queryLength: 3,
      limit: 100,
      failure: "workspace_root_not_directory",
    });
    assert.strictEqual(
      notDirContents.message,
      "Workspace path '/tmp/not-a-dir' is not a directory.",
    );

    const missingList = new ProjectListEntriesError({
      cwd: "/tmp/missing-repo",
      failure: "workspace_root_not_found",
    });
    assert.strictEqual(missingList.message, "Workspace folder '/tmp/missing-repo' does not exist.");

    const genericList = new ProjectListEntriesError({
      cwd: "/tmp/repo",
      failure: "directory_list_failed",
    });
    assert.strictEqual(genericList.message, "Failed to list workspace entries in '/tmp/repo'.");

    // Wire decoding preserves the server's message verbatim.
    const decoded = yield* decodeSearchEntriesError({
      _tag: "ProjectSearchEntriesError",
      cwd: "/tmp/missing-repo",
      failure: "workspace_root_not_found",
      message: "Custom server message.",
    });
    assert.strictEqual(decoded.message, "Custom server message.");
    assert.strictEqual(decoded.failure, "workspace_root_not_found");
  }),
);
