import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { CommandId, ProjectId, ThreadId } from "./baseSchemas.ts";
import { VcsStatusInput } from "./git.ts";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";
import {
  TaskFolderRepository,
  WorkspaceAddTaskFolderRepositoryInput,
  WorkspaceListFoldersResult,
} from "./workspaceFolders.ts";

import {
  ProjectFaviconPath,
  ReceivedProjectIcon,
  StoredProjectIcon,
  ProjectReadFileError,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectCreatePayload,
  ProjectUpdatePayload,
  ProjectMutation,
  ProjectTrackedFolders,
  ProjectSearchContentsError,
  ProjectSearchEntriesError,
  ProjectWriteFileError,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "./project.ts";

const decodeProjectCreatePayload = Schema.decodeUnknownSync(ProjectCreatePayload);
const decodeProjectUpdatePayload = Schema.decodeUnknownSync(ProjectUpdatePayload);
const decodeProjectMutation = Schema.decodeUnknownSync(ProjectMutation);
const decodeProjectReadFileInput = Schema.decodeUnknownSync(ProjectReadFileInput);
const decodeProjectWriteFileInput = Schema.decodeUnknownSync(ProjectWriteFileInput);
const encodeProjectReadFileResult = Schema.encodeSync(ProjectReadFileResult);
const encodeProjectWriteFileInput = Schema.encodeSync(ProjectWriteFileInput);

describe("project RPC errors", () => {
  it("validates the optional original content digest on save", () => {
    const input = { cwd: "/workspace", relativePath: "main.swift", contents: "edited" };
    const expectedContentSha256 = "ab".repeat(32);
    expect(decodeProjectWriteFileInput({ ...input, expectedContentSha256 })).toEqual({
      ...input,
      expectedContentSha256,
    });
    for (const invalid of ["", "ab", "g".repeat(64), expectedContentSha256.toUpperCase()]) {
      expect(() =>
        decodeProjectWriteFileInput({ ...input, expectedContentSha256: invalid }),
      ).toThrow();
    }
  });

  it("keeps repairs and create-only requests separate from ordinary writes", () => {
    const path = { cwd: "/workspace", relativePath: "main.swift" };
    const read = { ...path, includeInvalidUtf8: true };
    expect(decodeProjectReadFileInput(read)).toEqual(read);
    const result = {
      relativePath: path.relativePath,
      contents: "",
      byteLength: 1,
      truncated: false,
      readOnly: true,
      supportsConditionalWrite: true,
      supportsCreateOnly: true,
      invalidUtf8Base64: "/w==",
    };
    expect(encodeProjectReadFileResult(result)).toEqual(result);

    const repair = { contents: "fixed", expectedBytesSha256: "ab".repeat(32) };
    const request = { ...path, repair };
    const encoded = encodeProjectWriteFileInput(decodeProjectWriteFileInput(request));
    expect(encoded).toEqual(request);
    const legacyWrite = Schema.Struct({
      cwd: Schema.String,
      relativePath: Schema.String,
      contents: Schema.String,
    });
    expect(() => Schema.decodeUnknownSync(legacyWrite)(encoded)).toThrow();
    const create = { contents: "\uFEFFdraft" };
    const copy = { ...path, create };
    const encodedCopy = encodeProjectWriteFileInput(decodeProjectWriteFileInput(copy));
    expect(encodedCopy).toEqual(copy);
    expect(() => Schema.decodeUnknownSync(legacyWrite)(encodedCopy)).toThrow();
    const exchange = { contents: "draft", expectedContentSha256: "ab".repeat(32) };
    const checked = { ...path, exchange };
    expect(encodeProjectWriteFileInput(decodeProjectWriteFileInput(checked))).toEqual(checked);
    expect(() => Schema.decodeUnknownSync(legacyWrite)(checked)).toThrow();
    for (const mixed of [
      { ...checked, contents: "unconditional" },
      { ...copy, exchange },
      { ...copy, contents: "" },
      { ...copy, expectedContentSha256: repair.expectedBytesSha256 },
      { ...copy, repair },
      { ...path, contents: "ordinary", create: null },
      { ...request, contents: "" },
      { ...request, expectedContentSha256: repair.expectedBytesSha256 },
      { ...path, contents: "ordinary", repair: null },
      { ...path, repair: { contents: "" } },
      { ...path, repair: { ...repair, expectedBytesSha256: "bad" } },
    ]) {
      expect(() => decodeProjectWriteFileInput(mixed)).toThrow();
    }
  });

  it("accepts deeply nested file paths longer than 512 characters", () => {
    const relativePath = ["a".repeat(200), "b".repeat(200), "c".repeat(110), "demo.txt"].join("/");
    expect(relativePath).toHaveLength(521);
    const cwd = "/workspace";
    expect(decodeProjectReadFileInput({ cwd, relativePath })).toEqual({
      cwd,
      relativePath,
    });
    expect(decodeProjectWriteFileInput({ cwd, relativePath, contents: "edited" })).toEqual({
      cwd,
      relativePath,
      contents: "edited",
    });
  });

  it("keeps whitespace in file paths across the wire", () => {
    const roundTrip = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S["Type"]) =>
      Schema.decodeUnknownSync(schema)(Schema.encodeSync(schema)(value));
    const storedRepositories = Schema.fromJsonString(Schema.Array(TaskFolderRepository));

    for (const relativePath of [" ", " report.txt", "report.txt\t"]) {
      const cwd = "/workspace";
      const resolvedPath = `${cwd}/${relativePath}`;
      expect(roundTrip(ProjectReadFileInput, { cwd, relativePath }).relativePath).toBe(
        relativePath,
      );
      expect(
        roundTrip(ProjectWriteFileInput, { cwd, relativePath, contents: "" }).relativePath,
      ).toBe(relativePath);
      expect(
        roundTrip(ProjectReadFileResult, {
          relativePath,
          contents: "",
          byteLength: 0,
          truncated: false,
        }).relativePath,
      ).toBe(relativePath);
      expect(roundTrip(ProjectWriteFileResult, { relativePath }).relativePath).toBe(relativePath);
      const folderPath = `${cwd}/${relativePath}`;
      const folder = { path: folderPath, name: "deps" };
      expect(roundTrip(ProjectTrackedFolders, [folder])).toEqual([folder]);
      const listing = { folders: [{ ...folder, state: "plain" as const }] };
      expect(roundTrip(WorkspaceListFoldersResult, listing)).toEqual(listing);
      const addRepository = { threadId: ThreadId.make("thread-1"), repositoryPath: folderPath };
      expect(roundTrip(WorkspaceAddTaskFolderRepositoryInput, addRepository)).toEqual(
        addRepository,
      );
      const repositories = [
        { repositoryPath: folderPath, worktreePath: `/task/${relativePath}`, name: folder.name },
      ];
      expect(roundTrip(storedRepositories, repositories)).toEqual(repositories);
      const status = { cwd: repositories[0]!.worktreePath };
      expect(roundTrip(VcsStatusInput, status)).toEqual(status);
      const untrack = {
        type: "project.update" as const,
        commandId: CommandId.make("untrack-folder"),
        projectId: ProjectId.make("project-1"),
        untrackFolders: [folderPath],
      };
      expect(roundTrip(ProjectMutation, untrack)).toEqual(untrack);
      for (const FileError of [ProjectReadFileError, ProjectWriteFileError]) {
        const error = new FileError({
          cwd,
          relativePath,
          failure: "operation_failed",
          resolvedPath,
          operationPath: resolvedPath,
        });
        expect(roundTrip(FileError, error)).toMatchObject({
          relativePath,
          resolvedPath,
          operationPath: resolvedPath,
        });
      }
    }
  });

  it("derives stable messages from structured request context while retaining causes", () => {
    const cause = new Error("sensitive platform detail");
    const searchError = new ProjectSearchEntriesError({
      cwd: "/workspace",
      queryLength: "authorization: Bearer secret-token".length,
      limit: 20,
      failure: "search_index_search_failed",
      normalizedCwd: "/workspace",
      detail: "index unavailable",
      cause,
    });
    const readError = new ProjectReadFileError({
      cwd: "/workspace",
      relativePath: "src/index.ts",
      failure: "operation_failed",
      operation: "read",
      operationPath: "/workspace/src/index.ts",
      resolvedPath: "/workspace/src/index.ts",
      cause,
    });

    expect(searchError.message).toBe("Failed to search workspace entries in '/workspace'.");
    expect(searchError.message).not.toContain(cause.message);
    expect(searchError.normalizedCwd).toBe("/workspace");
    expect(searchError.queryLength).toBe("authorization: Bearer secret-token".length);
    expect(searchError).not.toHaveProperty("query");
    expect(searchError.message).not.toMatch(/Bearer|secret-token/);
    expect(searchError.cause).toBe(cause);
    expect(readError.message).toBe("Failed to read workspace file 'src/index.ts' in '/workspace'.");
    expect(readError.message).not.toContain(cause.message);
    expect(readError.cause).toBe(cause);

    const contentSearchError = new ProjectSearchContentsError({
      cwd: "/workspace",
      queryLength: "authorization: Bearer secret-token".length,
      limit: 100,
      failure: "search_index_search_failed",
      cause,
    });
    expect(contentSearchError.message).toBe("Failed to search workspace contents in '/workspace'.");
    expect(contentSearchError.message).not.toContain(cause.message);
    expect(contentSearchError).not.toHaveProperty("query");
    expect(contentSearchError.cause).toBe(cause);
  });

  it("decodes legacy message-only errors during rolling upgrades", () => {
    const decodeSearchError = Schema.decodeUnknownSync(ProjectSearchEntriesError);
    const decodeWriteError = Schema.decodeUnknownSync(ProjectWriteFileError);

    const searchError = decodeSearchError({
      _tag: "ProjectSearchEntriesError",
      message: "Legacy project search failure.",
      query: "legacy sensitive query",
    });
    const writeError = decodeWriteError({
      _tag: "ProjectWriteFileError",
      message: "Legacy project write failure.",
    });

    expect(searchError.message).toBe("Legacy project search failure.");
    expect(searchError.cwd).toBeUndefined();
    expect(searchError.queryLength).toBeUndefined();
    expect(searchError).not.toHaveProperty("query");
    expect(searchError.failure).toBeUndefined();
    expect(writeError.message).toBe("Legacy project write failure.");
    expect(writeError.relativePath).toBeUndefined();
    expect(writeError.failure).toBeUndefined();
  });
});

describe("shared project payloads", () => {
  it("preserves omitted, false, and null values through RPC envelopes", () => {
    const create = decodeProjectCreatePayload({
      title: " Example ",
      workspaceRoot: "/workspace",
      createWorkspaceRootIfMissing: false,
    });
    const update = decodeProjectUpdatePayload({
      autoPull: false,
      defaultModelSelection: null,
      faviconPath: null,
    });
    const envelope = { commandId: "command", projectId: "project" };
    expect(decodeProjectMutation({ type: "project.create", ...envelope, ...create })).toEqual({
      type: "project.create",
      ...envelope,
      title: "Example",
      workspaceRoot: "/workspace",
      createWorkspaceRootIfMissing: false,
    });
    expect(decodeProjectMutation({ type: "project.update", ...envelope, ...update })).toEqual({
      type: "project.update",
      ...envelope,
      autoPull: false,
      defaultModelSelection: null,
      faviconPath: null,
    });
    expect(Object.hasOwn(create, "scripts")).toBe(false);
    expect(Object.hasOwn(update, "title")).toBe(false);
    expect(
      decodeProjectMutation({ type: "project.update", ...envelope, title: undefined }),
    ).toHaveProperty("title", undefined);
  });
});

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

const decodeStoredIcon = Schema.decodeUnknownEffect(StoredProjectIcon);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);

effectIt.effect("reads monograms stored in the pre-v2 fallback shape", () =>
  Effect.gen(function* () {
    const monogram = { kind: "monogram", text: "T3", color: "violet" } as const;
    const fallback = { kind: "lucide", name: "folder-code", color: "violet" } as const;
    for (const legacy of [
      { ...fallback, monogramText: "T3" },
      { ...fallback, monogram: "T3" },
    ]) {
      assert.deepEqual(yield* decodeStoredIcon(legacy), monogram);
      assert.deepEqual(yield* decodeReceivedIcon(legacy), monogram);
    }
  }),
);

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
