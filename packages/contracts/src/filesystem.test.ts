import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  FilesystemBrowseError,
  FilesystemCreateDirectoryError,
  FilesystemCreateDirectoryInput,
} from "./filesystem.ts";
import { ProjectCreateNewInput } from "./project.ts";
import { WsFilesystemCreateDirectoryRpc } from "./index.ts";

const createDirectoryRpcError = WsFilesystemCreateDirectoryRpc.errorSchema;
const encodeCreateDirectoryRpcError = Schema.encodeSync(createDirectoryRpcError);
const decodeCreateDirectoryRpcError = Schema.decodeSync(createDirectoryRpcError);
const encodeCreateDirectoryError = Schema.encodeSync(FilesystemCreateDirectoryError);
const decodeCreateDirectoryError = Schema.decodeSync(FilesystemCreateDirectoryError);

describe("FilesystemBrowseError", () => {
  it("derives a stable message from browse context while retaining the cause", () => {
    const cause = new Error("sensitive filesystem detail");
    const error = new FilesystemBrowseError({
      cwd: "/workspace",
      partialPath: "./src/mai",
      failure: "read_directory_failed",
      parentPath: "/workspace/src",
      cause,
    });

    expect(error.message).toBe("Failed to browse filesystem path './src/mai' from '/workspace'.");
    expect(error.message).not.toContain(cause.message);
    expect(error.cause).toBe(cause);
  });

  it("decodes legacy message-only errors during rolling upgrades", () => {
    const decodeError = Schema.decodeUnknownSync(FilesystemBrowseError);
    const error = decodeError({
      _tag: "FilesystemBrowseError",
      message: "Legacy filesystem browse failure.",
    });

    expect(error.message).toBe("Legacy filesystem browse failure.");
    expect(error.partialPath).toBeUndefined();
    expect(error.failure).toBeUndefined();
  });
});

describe("FilesystemCreateDirectoryInput", () => {
  const decode = Schema.decodeUnknownSync(FilesystemCreateDirectoryInput);

  it("trims the name and paths", () => {
    expect(decode({ parentPath: " ./src ", name: " My folder ", cwd: " /workspace " })).toEqual({
      parentPath: "./src",
      name: "My folder",
      cwd: "/workspace",
    });
  });

  it.each([
    { parentPath: "/workspace", name: " " },
    { parentPath: "/workspace", name: "a".repeat(256) },
    { parentPath: "a".repeat(513), name: "src" },
    { parentPath: "/workspace", name: "src", cwd: "a".repeat(513) },
  ])("rejects blank names and oversized strings", (input) => {
    expect(() => decode(input)).toThrow();
  });
});

it("round-trips a directory creation error with its failure code", () => {
  const error = new FilesystemCreateDirectoryError({
    parentPath: "/workspace",
    name: "src",
    failure: "already_exists",
    message: "A folder or file with that name already exists.",
  });

  const encoded = encodeCreateDirectoryRpcError(error);
  expect(decodeCreateDirectoryRpcError(encoded)).toMatchObject({
    _tag: "FilesystemCreateDirectoryError",
    parentPath: "/workspace",
    name: "src",
    failure: "already_exists",
    message: error.message,
  });
});

it("keeps the directory name absent when an error has no name context", () => {
  const error = decodeCreateDirectoryError({
    _tag: "FilesystemCreateDirectoryError",
    message: "Failed to create the folder.",
  });
  expect(encodeCreateDirectoryError(error).name).toBeUndefined();
});

it("accepts named project creation with or without a bounded destination path", () => {
  const decode = Schema.decodeUnknownSync(ProjectCreateNewInput);

  expect(decode({ name: "Project" })).toEqual({ name: "Project" });
  expect(decode({ name: "Project", parentPath: " ~/Code " })).toEqual({
    name: "Project",
    parentPath: "~/Code",
  });
  expect(() => decode({ name: "Project", parentPath: "a".repeat(513) })).toThrow();
});
