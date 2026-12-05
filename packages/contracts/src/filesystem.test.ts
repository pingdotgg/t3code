import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  FilesystemBrowseError,
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  FilesystemGetMetadataInput,
} from "./filesystem.ts";

const encodeGetMetadataInput = Schema.encodeSync(FilesystemGetMetadataInput);
const decodeGetMetadataInput = Schema.decodeUnknownSync(FilesystemGetMetadataInput);
const encodeBrowseInput = Schema.encodeSync(FilesystemBrowseInput);
const decodeBrowseInput = Schema.decodeUnknownSync(FilesystemBrowseInput);
const encodeBrowseResult = Schema.encodeSync(FilesystemBrowseResult);
const decodeBrowseResult = Schema.decodeUnknownSync(FilesystemBrowseResult);
const encodeBrowseError = Schema.encodeSync(FilesystemBrowseError);
const decodeBrowseError = Schema.decodeUnknownSync(FilesystemBrowseError);

describe("FilesystemGetMetadataInput", () => {
  it("accepts nested paths up to 4096 characters and rejects longer paths", () => {
    const deep = `/${"segment/".repeat(75)}deep.txt`;
    const maxLen = `/${"a".repeat(4095)}`;
    expect(decodeGetMetadataInput({ paths: [deep, maxLen] })).toEqual({ paths: [deep, maxLen] });
    expect(() => decodeGetMetadataInput({ paths: [`/${"a".repeat(4096)}`] })).toThrow();
  });

  it("preserves literal edge whitespace in paths while rejecting blank strings", () => {
    const input = { paths: ["/tmp/notes ", " /tmp/leading"] };
    const encoded = encodeGetMetadataInput(input);

    expect(encoded).toEqual(input);
    expect(decodeGetMetadataInput(encoded)).toEqual(input);
    expect(() => decodeGetMetadataInput({ paths: [""] })).toThrow();
    expect(() => decodeGetMetadataInput({ paths: ["   "] })).toThrow();
  });
});

describe("FilesystemBrowseInput", () => {
  it("accepts paths up to 4096 characters and rejects longer ones", () => {
    const maxLen = `/${"a".repeat(4095)}`;
    const tooLong = `/${"a".repeat(4096)}`;
    expect(decodeBrowseInput({ partialPath: maxLen, cwd: maxLen })).toEqual({
      partialPath: maxLen,
      cwd: maxLen,
    });
    expect(() => decodeBrowseInput({ partialPath: tooLong })).toThrow();
    expect(() => decodeBrowseInput({ partialPath: "./child", cwd: tooLong })).toThrow();
  });

  it("preserves literal edge whitespace in cwd while rejecting blank strings", () => {
    const input = { partialPath: "./src", cwd: "/tmp/project " };
    const encoded = encodeBrowseInput(input);

    expect(encoded).toEqual(input);
    expect(decodeBrowseInput(encoded)).toEqual(input);
    expect(() => decodeBrowseInput({ partialPath: "./src", cwd: "   " })).toThrow();
  });
});

describe("FilesystemBrowseResult", () => {
  it("round-trips the exact parent path when it ends in a space", () => {
    const result = {
      parentPath: "/tmp/t3-browse/repo ",
      entries: [{ name: "child", fullPath: "/tmp/t3-browse/repo /child" }],
    };
    const encoded = encodeBrowseResult(result);

    expect(encoded).toEqual(result);
    expect(decodeBrowseResult(encoded)).toEqual(result);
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

  it("round-trips the exact parent path and cwd when reading the directory fails", () => {
    const cwd = "/tmp/t3-browse/project ";
    const parentPath = "/tmp/t3-browse/missing ";
    const error = new FilesystemBrowseError({
      cwd,
      partialPath: `${parentPath}/`,
      failure: "read_directory_failed",
      parentPath,
      pathMissing: true,
    });
    const encoded = encodeBrowseError(error);

    expect(encoded.cwd).toBe(cwd);
    expect(decodeBrowseError(encoded).cwd).toBe(cwd);
    expect(encoded.parentPath).toBe(parentPath);
    expect(decodeBrowseError(encoded).parentPath).toBe(parentPath);
  });

  it("decodes legacy message-only errors during rolling upgrades", () => {
    const error = decodeBrowseError({
      _tag: "FilesystemBrowseError",
      message: "Legacy filesystem browse failure.",
    });

    expect(error.message).toBe("Legacy filesystem browse failure.");
    expect(error.partialPath).toBeUndefined();
    expect(error.failure).toBeUndefined();
  });
});
