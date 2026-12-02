import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  FilesystemBrowseError,
  FilesystemBrowseInput,
  FilesystemGetMetadataInput,
} from "./filesystem.ts";

const decodeFilesystemBrowseInput = Schema.decodeUnknownSync(FilesystemBrowseInput);

describe("FilesystemGetMetadataInput", () => {
  it("accepts nested paths up to 4096 characters and rejects longer paths", () => {
    const decode = Schema.decodeUnknownSync(FilesystemGetMetadataInput);
    const deep = `/${"segment/".repeat(75)}deep.txt`;
    const maxLen = `/${"a".repeat(4095)}`;
    expect(decode({ paths: [deep, maxLen] })).toEqual({ paths: [deep, maxLen] });
    expect(() => decode({ paths: [`/${"a".repeat(4096)}`] })).toThrow();
  });
});

describe("FilesystemBrowseInput", () => {
  it("accepts deep paths up to 4096 characters and rejects longer ones", () => {
    const deepPath = `/${["a".repeat(180), "b".repeat(180), "c".repeat(180)].join("/")}/`;
    expect(deepPath.length).toBeGreaterThan(512);
    expect(decodeFilesystemBrowseInput({ partialPath: deepPath, cwd: deepPath })).toEqual({
      partialPath: deepPath,
      cwd: deepPath,
    });

    const maxPath = `/${"x".repeat(4095)}`;
    expect(maxPath).toHaveLength(4096);
    expect(decodeFilesystemBrowseInput({ partialPath: maxPath, cwd: maxPath })).toEqual({
      partialPath: maxPath,
      cwd: maxPath,
    });

    const overMaxPath = `/${"x".repeat(4096)}`;
    expect(overMaxPath).toHaveLength(4097);
    expect(() => decodeFilesystemBrowseInput({ partialPath: overMaxPath })).toThrow();
    expect(() =>
      decodeFilesystemBrowseInput({ partialPath: "./child", cwd: overMaxPath }),
    ).toThrow();
  });
});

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
