import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  FilesystemBrowseError,
  FilesystemCreateDirectoryError,
  FilesystemCreateDirectoryInput,
  FilesystemSearchDirectoriesInput,
} from "./filesystem.ts";
import { ProjectCreateNewInput } from "./project.ts";
import {
  WsFilesystemCreateDirectoryRpc,
  WsFilesystemPlacesRpc,
  WsFilesystemSearchDirectoriesRpc,
} from "./index.ts";

const createDirectoryRpcError = WsFilesystemCreateDirectoryRpc.errorSchema;
const encodeCreateDirectoryRpcError = Schema.encodeSync(createDirectoryRpcError);
const decodeCreateDirectoryRpcError = Schema.decodeSync(createDirectoryRpcError);
const encodeCreateDirectoryError = Schema.encodeSync(FilesystemCreateDirectoryError);
const decodeCreateDirectoryError = Schema.decodeSync(FilesystemCreateDirectoryError);
const placesCodec = WsFilesystemPlacesRpc.successSchema;
const encodePlaces = Schema.encodeSync(placesCodec);
const decodePlaces = Schema.decodeUnknownSync(placesCodec);
const searchCodec = WsFilesystemSearchDirectoriesRpc.successSchema;
const encodeSearch = Schema.encodeSync(searchCodec);
const decodeSearch = Schema.decodeUnknownSync(searchCodec);
const encodeSearchError = Schema.encodeSync(WsFilesystemSearchDirectoriesRpc.errorSchema);
const decodeSearchError = Schema.decodeUnknownSync(WsFilesystemSearchDirectoriesRpc.errorSchema);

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

describe("FilesystemSearchDirectoriesInput", () => {
  const decode = Schema.decodeUnknownSync(FilesystemSearchDirectoriesInput);

  it("trims the root and query and leaves limits optional", () => {
    expect(decode({ rootPath: " ~/Code ", query: " docs/work " })).toEqual({
      rootPath: "~/Code",
      query: "docs/work",
    });
    expect(decode({ rootPath: "/", query: "t3", limit: 100, maxDepth: 6 })).toMatchObject({
      limit: 100,
      maxDepth: 6,
    });
  });

  it.each([
    { rootPath: " ", query: "t3" },
    { rootPath: "/", query: " " },
    { rootPath: "a".repeat(513), query: "t3" },
    { rootPath: "/", query: "a".repeat(129) },
    { rootPath: "/", query: "t3", limit: 0 },
    { rootPath: "/", query: "t3", limit: 101 },
    { rootPath: "/", query: "t3", limit: 1.5 },
    { rootPath: "/", query: "t3", maxDepth: 7 },
  ])("rejects blank, oversized, and out-of-range input", (input) => {
    expect(() => decode(input)).toThrow();
  });
});

it("round-trips places and directory search results over their RPCs", () => {
  const places = {
    homePath: "/Users/me",
    places: [
      { id: "home", label: "Home", path: "/Users/me", kind: "home", group: "favorites" },
      {
        id: "volume:/Volumes/Secret",
        label: "Secret",
        path: "/Volumes/Secret",
        kind: "volume",
        group: "locations",
      },
    ],
  } as const;
  expect(decodePlaces(encodePlaces(places))).toEqual(places);
  expect(() =>
    decodePlaces({
      ...places,
      places: [{ ...places.places[0], kind: "trash" }],
    }),
  ).toThrow();

  const search = {
    rootPath: "/Users/me",
    entries: [{ name: "work", fullPath: "/Users/me/docs/work", relativePath: "docs/work" }],
    truncated: true,
  };
  expect(decodeSearch(encodeSearch(search))).toEqual(search);
  expect(
    decodeSearchError(
      encodeSearchError(
        new FilesystemBrowseError({
          partialPath: "./src",
          failure: "current_project_required",
        }),
      ),
    ),
  ).toMatchObject({ _tag: "FilesystemBrowseError", failure: "current_project_required" });
});
