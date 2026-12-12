import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import * as Schema from "effect/Schema";

export const PatchFile = Schema.Struct({
  path: Schema.String,
  previousPath: Schema.NullOr(Schema.String),
  changeType: Schema.String,
  additions: Schema.Number,
  deletions: Schema.Number,
  diffStr: Schema.String,
  /** Set for a tracked repository's file in a multi-repository thread diff. */
  repository: Schema.optionalKey(Schema.String),
  /** The server's change type, needed to fetch both sides for context expansion. */
  reviewChangeType: Schema.optionalKey(Schema.String),
});
export type PatchFile = typeof PatchFile.Type;

const DIFF_HEADER = /^diff --git (?<a>"(?:[^"\\]|\\.)*"|\S+) (?<b>"(?:[^"\\]|\\.)*"|\S+)$/m;

function stripSidePrefix(token: string): string {
  const path = token.startsWith('"') ? unquoteGitPatchPath(token) : token;
  return path.replace(/^[ab]\//, "");
}

function countPatchLines(chunk: string): {
  readonly additions: number;
  readonly deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of chunk.split("\n")) {
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

function changeTypeOf(chunk: string): string {
  if (/^new file mode/m.test(chunk)) return "added";
  if (/^deleted file mode/m.test(chunk)) return "deleted";
  if (/^rename from /m.test(chunk)) return "renamed";
  return "modified";
}

/** Splits a multi-file unified diff into one patch per file. */
export function splitPatchByFile(diff: string): ReadonlyArray<PatchFile> {
  if (diff.trim().length === 0) return [];
  const chunks = diff.split(/(?=^diff --git )/m).filter((chunk) => chunk.trim().length > 0);
  const files: Array<PatchFile> = [];
  for (const chunk of chunks) {
    const header = DIFF_HEADER.exec(chunk);
    if (!header?.groups) continue;
    const oldPath = stripSidePrefix(header.groups.a ?? "");
    const newPath = stripSidePrefix(header.groups.b ?? "");
    const changeType = changeTypeOf(chunk);
    files.push({
      path: newPath,
      previousPath: changeType === "renamed" && oldPath !== newPath ? oldPath : null,
      changeType,
      ...countPatchLines(chunk),
      diffStr: chunk,
    });
  }
  return files;
}
