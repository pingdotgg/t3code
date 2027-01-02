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

const INDEX_PATCH_HEADER =
  /^Index: [^\r\n]+\r?\n=+\r?\n--- ([^\r\n]+)\r?\n\+\+\+ ([^\r\n]+)(\r?\n|$)/;
const NULL_SIDES = new Set(["/dev/null", '"/dev/null"', "'/dev/null'"]);

/**
 * apps/web's toolCallDiff: OpenCode records a lone file add or delete as a one-file `Index:` edit
 * patch, so it would read as a modification; give it the git add/delete header its operation says.
 */
export function loneFileOperationPatch(
  patch: string,
  operation: string | undefined,
  changes: ReadonlyArray<{ readonly operation: string }> | undefined,
): string {
  const added = operation === "create";
  const op = added ? "added" : operation === "delete" ? "deleted" : "";
  const change = changes?.[0];
  // OpenCode 1 omits lone add/delete changes; OpenCode 2 keeps one `added`/`deleted` entry.
  const loneChange = !change || (changes?.length === 1 && change.operation === op);
  if (!op || !loneChange || patch.includes("\ndiff --git ")) return patch;
  const header = INDEX_PATCH_HEADER.exec(patch);
  if (!header) return patch;
  const body = patch.slice(header[0].length);
  const [before = "", after = ""] = [header[1]!, header[2]!].map((side) =>
    side.split("\t")[0]!.trim(),
  );
  if (NULL_SIDES.has(before) || NULL_SIDES.has(after)) return patch;
  const name = before.replace(/^a\//, "");
  if (name !== after.replace(/^b\//, "")) return patch;
  if (/^(?:Binary files .+ differ|GIT binary patch)\r?$/m.test(body)) return patch;
  if (/^(?:Index: |--- [^\r\n]*\r?\n\+\+\+ )/m.test(body)) return patch;
  const counts = countPatchLines(body.replaceAll("\r\n", "\n"));
  if (added ? counts.deletions > 0 : counts.additions > 0) return patch;
  const eol = header[3] || "\n";
  const [a, b] = [JSON.stringify(`a/${name}`), JSON.stringify(`b/${name}`)];
  return `diff --git ${a} ${b}${eol}${added ? "new" : "deleted"} file mode 100644${eol}--- ${added ? "/dev/null" : a}${eol}+++ ${added ? b : "/dev/null"}${eol}${body}`;
}
