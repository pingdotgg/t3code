import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { loneFileOperationPatch } from "../domain/patch.ts";
import { loadDiffs } from "./pierreDiff.ts";

it.effect("CUDA and upper-case file names get their language's colours, as apps/web (#51146)", () =>
  Effect.gen(function* () {
    const diffs = yield* loadDiffs;
    expect(diffs.getFiletypeFromFileName("kernel.cu")).toBe("cuda");
    expect(diffs.getFiletypeFromFileName("kernel.cuh")).toBe("cuda");
    expect(diffs.getFiletypeFromFileName("MAIN.PY")).toBe("python");
  }),
);

it.effect(
  "a lone OpenCode Index: patch reads as added or deleted from its operation, as apps/web (#60500)",
  () =>
    Effect.gen(function* () {
      const diffs = yield* loadDiffs;
      const file = (path: string, hunk: string, before = path, after = path) =>
        `Index: ${path}\n${"=".repeat(67)}\n--- ${before}\n+++ ${after}\n${hunk}`;
      const types = (patch: string) =>
        diffs.parsePatchFiles(patch).flatMap((p) => p.files.map((f) => [f.name, f.type]));
      const created = file("/w/new file.txt", "@@ -0,0 +1,1 @@\n+new\n");
      const deleted = file("/w/old.txt", "@@ -1,1 +0,0 @@\n-old\n");

      // OpenCode 1 records no changes; OpenCode 2 records one `added`/`deleted` entry.
      expect(types(loneFileOperationPatch(created, "create", undefined))).toEqual([
        ["/w/new file.txt", "new"],
      ]);
      expect(types(loneFileOperationPatch(deleted, "delete", [{ operation: "deleted" }]))).toEqual([
        ["/w/old.txt", "deleted"],
      ]);

      // A multi-file patch, an edit hunk, or a patch whose header contradicts the operation is kept.
      for (const diffStr of [
        `${created}\n${file("/w/other.txt", "@@ -1,1 +1,1 @@\n-a\n+b\n")}`,
        file("/w/a.txt", "@@ -1,1 +1,1 @@\n-old\n+new\n"),
        file("/w/old.txt", "@@ -1,1 +0,0 @@\n-old\n", "/w/old.txt", "/dev/null"),
      ]) {
        expect(loneFileOperationPatch(diffStr, "create", undefined)).toBe(diffStr);
      }
    }),
);
