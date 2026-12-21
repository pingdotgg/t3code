import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ProjectId } from "./baseSchemas.ts";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";
import { ProjectFaviconPath, ReceivedProjectIcon } from "./project.ts";
import {
  TaskFolder,
  WorkspaceScanFoldersInput,
  WorkspaceScanFoldersResult,
} from "./workspaceFolders.ts";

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

const encodeScanResult = Schema.encodeEffect(WorkspaceScanFoldersResult);
const decodeScanResult = Schema.decodeEffect(WorkspaceScanFoldersResult);
const encodeTaskFolder = Schema.encodeEffect(TaskFolder);
const decodeTaskFolder = Schema.decodeEffect(TaskFolder);
const decodeScanInput = Schema.decodeEffect(WorkspaceScanFoldersInput);

effectIt.effect("workspace scan and task folder paths keep edge whitespace", () =>
  Effect.gen(function* () {
    const scanResult = {
      workspaceRoot: "/tmp/ws ",
      isGitRepository: false,
      codeWorkspaceFile: "/tmp/ws /team.code-workspace",
      folders: [
        { path: "/tmp/ws /repo ", name: "repo", isGitRepository: true, source: "child" as const },
      ],
    };
    const taskFolder = {
      root: "/tmp/task ",
      projectId: ProjectId.make("project-1"),
      projectRoot: "/tmp/ws ",
      anchor: "/tmp/ws ",
      projectPath: "/tmp/task /ws ",
      projectIsWorktree: true,
      repositories: [],
    };
    assert.deepStrictEqual(
      yield* decodeScanResult(yield* encodeScanResult(scanResult)),
      scanResult,
    );
    assert.deepStrictEqual(
      yield* decodeTaskFolder(yield* encodeTaskFolder(taskFolder)),
      taskFolder,
    );

    const blank = yield* Effect.exit(decodeScanInput({ workspaceRoot: "   " }));
    assert.strictEqual(blank._tag, "Failure");
  }),
);
