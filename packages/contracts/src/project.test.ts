import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";

import {
  ProjectFaviconPath,
  ReceivedProjectIcon,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectWriteFileInput,
} from "./project.ts";

const decodeProjectReadFileInput = Schema.decodeUnknownSync(ProjectReadFileInput);
const decodeProjectWriteFileInput = Schema.decodeUnknownSync(ProjectWriteFileInput);
const encodeProjectReadFileResult = Schema.encodeSync(ProjectReadFileResult);
const encodeProjectWriteFileInput = Schema.encodeSync(ProjectWriteFileInput);

describe("checked file writes", () => {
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
    const checkout = { repository: "ab".repeat(32), branch: "feature" };
    const guardedCopy = { ...path, create: { checkout, update: create } };
    const encodedGuardedCopy = encodeProjectWriteFileInput(
      decodeProjectWriteFileInput(guardedCopy),
    );
    expect(encodedGuardedCopy).toEqual(guardedCopy);
    const legacyCopy = Schema.Struct({ create: Schema.Struct({ contents: Schema.String }) });
    expect(() => Schema.decodeUnknownSync(legacyCopy)(encodedGuardedCopy)).toThrow();
    const guarded = { ...path, exchange: { checkout, update: exchange } };
    expect(encodeProjectWriteFileInput(decodeProjectWriteFileInput(guarded))).toEqual(guarded);
    const idle = { ...path, exchange: { checkout, whenIdle: exchange } };
    const encodedIdle = encodeProjectWriteFileInput(decodeProjectWriteFileInput(idle));
    expect(encodedIdle).toEqual(idle);
    const legacyExchange = Schema.Struct({ exchange: Schema.Struct({ update: Schema.Unknown }) });
    expect(() => Schema.decodeUnknownSync(legacyExchange)(encodedIdle)).toThrow();
    for (const mixed of [
      { ...path, exchange: { ...idle.exchange, update: exchange } },
      { ...path, create: { ...create, checkout } },
      { ...path, exchange: { ...exchange, checkout } },
      { ...path, exchange: { ...guarded.exchange, ...exchange } },
      { ...path, exchange: { checkout: "unavailable", update: exchange } },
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
});

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);

it.effect("project favicon paths accept only supported image files", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath("brand/icon.svg"), "brand/icon.svg");
    assert.strictEqual(
      yield* decodeFaviconPath("Resources/AppIcon.icns"),
      "Resources/AppIcon.icns",
    );
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath(".env")))._tag, "Failure");
  }),
);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);

it.effect("an icon kind from a newer server shows the default icon", () =>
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
