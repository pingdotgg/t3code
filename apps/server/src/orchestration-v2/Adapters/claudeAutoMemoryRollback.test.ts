import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";

import {
  claudeAutoMemoryDirectory,
  claudeAutoMemoryRestores,
  isClaudeAutoMemoryPath,
  isUnchangedSinceRemovedWrite,
} from "./claudeAutoMemoryRollback.ts";

const MEMORY = "/home/u/.claude/projects/-repo/memory";
const line = (uuid: string, parentUuid: string | null, toolUseResult?: unknown) =>
  JSON.stringify({ type: "user", uuid, parentUuid, isSidechain: false, toolUseResult });

const restores = (
  transcriptLines: ReadonlyArray<string>,
  cursorUuid: string | null,
  headUuid?: string,
) =>
  claudeAutoMemoryRestores({
    transcriptLines,
    headUuid,
    cursorUuid,
    isMemoryPath: (filePath) => filePath.startsWith(`${MEMORY}/`),
  });

describe("claudeAutoMemoryRestores", () => {
  const transcript = [
    line("a", null, {
      type: "create",
      filePath: `${MEMORY}/kept.md`,
      content: "kept",
      originalFile: null,
    }),
    line("cursor", "a"),
    line("b", "cursor", {
      type: "create",
      filePath: `${MEMORY}/MEMORY.md`,
      content: "- pineapple\n",
      originalFile: null,
    }),
    line("c", "b", {
      type: "update",
      filePath: "/repo/a.txt",
      content: "alpha\nbeta\n",
      originalFile: "alpha\n",
    }),
    line("d", "c", {
      filePath: `${MEMORY}/MEMORY.md`,
      oldString: "pineapple",
      newString: "mango",
      originalFile: "- pineapple\n",
    }),
    line("e", "d", {
      type: "update",
      filePath: `${MEMORY}/kept.md`,
      content: "kept, then pineapple",
      originalFile: "kept",
    }),
    "not json",
  ];

  it("undoes only the memory writes after the cursor, back to their state before it", () => {
    expect(restores(transcript, "cursor")).toEqual([
      { filePath: `${MEMORY}/kept.md`, expected: "kept, then pineapple", restore: "kept" },
      { filePath: `${MEMORY}/MEMORY.md`, expected: "- mango\n", restore: null },
    ]);
  });

  it("walks the whole active branch for a reset to thread start", () => {
    expect(restores(transcript, null).map((restore) => restore.restore)).toEqual([null, null]);
  });

  it("follows the pinned head instead of a rolled-back branch", () => {
    const abandoned = [
      ...transcript,
      line("x", "a", {
        type: "create",
        filePath: `${MEMORY}/other.md`,
        content: "other",
        originalFile: null,
      }),
    ];
    expect(restores(abandoned, "cursor", "e")).toHaveLength(2);
    expect(restores(abandoned, "cursor")).toEqual([]);
  });

  it("ignores the modified stamp Claude adds to a note, but not other changes", () => {
    const restore = {
      filePath: `${MEMORY}/note.md`,
      expected: "---\nmetadata:\n  modified: 2026-01-01T00:00:00Z\n---\npineapple\n",
      restore: null,
    };
    const stamped = "---\nmetadata:\n  modified: 2026-01-01T00:00:09Z\n---\npineapple\n";
    expect(isUnchangedSinceRemovedWrite(stamped, restore)).toBe(true);
    expect(isUnchangedSinceRemovedWrite(stamped.replace("pineapple", "mango"), restore)).toBe(
      false,
    );
    expect(isUnchangedSinceRemovedWrite(undefined, restore)).toBe(false);
    const body = { ...restore, expected: "pineapple\nmodified: false\n" };
    expect(isUnchangedSinceRemovedWrite("pineapple\nmodified: true\n", body)).toBe(false);
  });

  it("keeps another session's write that landed between two removed writes", () => {
    const interleaved = [
      line("cursor", null),
      line("a", "cursor", {
        type: "update",
        filePath: `${MEMORY}/MEMORY.md`,
        content: "a",
        originalFile: "old",
      }),
      line("b", "a", {
        type: "update",
        filePath: `${MEMORY}/MEMORY.md`,
        content: "c",
        originalFile: "b",
      }),
    ];
    expect(restores(interleaved, "cursor")).toEqual([
      { filePath: `${MEMORY}/MEMORY.md`, expected: "c", restore: "b" },
    ]);
  });
});

effectIt.layer(Path.layer)("configured auto-memory folder", (it) => {
  it.effect("takes the first source that sets it, and only a folder Claude Code accepts", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const directory = (...values: ReadonlyArray<unknown>) =>
        claudeAutoMemoryDirectory({
          settings: values.map((autoMemoryDirectory) => ({ autoMemoryDirectory })),
          home: "/home/u",
          path,
        });
      expect(directory(undefined, "/local/", "/user")).toBe("/local");
      expect(directory("~/notes")).toBe("/home/u/notes");
      // A refused value is not replaced by a lower source.
      for (const refused of ["notes", "/", "~/", "~/../other", 7]) {
        expect(directory(refused, "/user"), String(refused)).toBeUndefined();
      }
    }),
  );

  // A wrong match would let a rewind delete a file that is not a note.
  it.effect("matches only files inside a memory folder", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const isMemory = (filePath: string) =>
        isClaudeAutoMemoryPath(filePath, {
          path,
          projectsDir: "/home/u/.claude/projects",
          autoMemoryDirectory: "/notes",
        });
      expect(
        ["/notes/a.md", "/notes/topic/a.md", "/home/u/.claude/projects/-repo/memory/a.md"].filter(
          (filePath) => !isMemory(filePath),
        ),
      ).toEqual([]);
      expect(
        [
          "/notes",
          "/notes2/a.md",
          "/notes/../settings.json",
          "notes/a.md",
          "/home/u/.claude/projects/-repo/memory",
          "/home/u/.claude/projects/-repo/memory/../../-other/a.md",
          "/home/u/.claude/projects/../memory/a.md",
        ].filter(isMemory),
      ).toEqual([]);
    }),
  );
});
