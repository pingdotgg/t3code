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
  WorkspaceScannedFolder,
  WorkspaceTaskFolderInput,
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

const encodeScanFoldersInput = Schema.encodeEffect(WorkspaceScanFoldersInput);
const decodeScanFoldersInput = Schema.decodeEffect(WorkspaceScanFoldersInput);
const encodeScannedFolder = Schema.encodeEffect(WorkspaceScannedFolder);
const decodeScannedFolder = Schema.decodeEffect(WorkspaceScannedFolder);
const encodeScanFoldersResult = Schema.encodeEffect(WorkspaceScanFoldersResult);
const decodeScanFoldersResult = Schema.decodeEffect(WorkspaceScanFoldersResult);
const encodeTaskFolder = Schema.encodeEffect(TaskFolder);
const decodeTaskFolder = Schema.decodeEffect(TaskFolder);
const encodeTaskFolderInput = Schema.encodeEffect(WorkspaceTaskFolderInput);
const decodeTaskFolderInput = Schema.decodeEffect(WorkspaceTaskFolderInput);

effectIt.effect("workspace and task folder path schemas preserve edge whitespace", () =>
  Effect.gen(function* () {
    const scannedFolder = {
      path: "/tmp/dir/my repo ",
      name: "my repo",
      isGitRepository: true,
      source: "child" as const,
    };
    const scanInput = { workspaceRoot: "/tmp/dir/ws " };
    const scanResult = {
      workspaceRoot: "/tmp/dir/ws ",
      isGitRepository: false,
      codeWorkspaceFile: "/tmp/dir/ws /team.code-workspace",
      folders: [scannedFolder],
    };
    const taskFolder = {
      root: "/tmp/task ",
      projectId: ProjectId.make("project-1"),
      projectRoot: "/tmp/dir/ws ",
      anchor: " /tmp/dir",
      projectPath: "/tmp/task /project ",
      projectIsWorktree: true,
      repositories: [],
    };
    const taskFolderInput = { worktreePath: "/tmp/dir/child " };

    assert.deepStrictEqual(
      yield* decodeScanFoldersInput(yield* encodeScanFoldersInput(scanInput)),
      scanInput,
    );
    assert.deepStrictEqual(
      yield* decodeScannedFolder(yield* encodeScannedFolder(scannedFolder)),
      scannedFolder,
    );
    assert.deepStrictEqual(
      yield* decodeScanFoldersResult(yield* encodeScanFoldersResult(scanResult)),
      scanResult,
    );
    assert.deepStrictEqual(
      yield* decodeTaskFolder(yield* encodeTaskFolder(taskFolder)),
      taskFolder,
    );
    assert.deepStrictEqual(
      yield* decodeTaskFolderInput(yield* encodeTaskFolderInput(taskFolderInput)),
      taskFolderInput,
    );

    for (const blank of ["", "   "]) {
      const exits: ReadonlyArray<Effect.Effect<unknown, Schema.SchemaError>> = [
        decodeScanFoldersInput({ workspaceRoot: blank }),
        decodeScannedFolder({ ...scannedFolder, path: blank }),
        decodeScanFoldersResult({ ...scanResult, workspaceRoot: blank }),
        decodeScanFoldersResult({ ...scanResult, codeWorkspaceFile: blank }),
        decodeTaskFolder({ ...taskFolder, root: blank }),
        decodeTaskFolder({ ...taskFolder, projectRoot: blank }),
        decodeTaskFolder({ ...taskFolder, anchor: blank }),
        decodeTaskFolder({ ...taskFolder, projectPath: blank }),
        decodeTaskFolderInput({ worktreePath: blank }),
      ];
      for (const decoded of exits) {
        assert.strictEqual((yield* Effect.exit(decoded))._tag, "Failure");
      }
    }
  }),
);
