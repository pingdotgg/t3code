import type {
  FileEntry,
  OutsideReason,
  ReadingRow,
  ReadingVersion,
  ReviewNode,
} from "@t3tools/contracts/pipelineReadingPath";
import { structuredPatch, type StructuredPatchHunk } from "diff";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- snapshot and hunk IDs are computed synchronously inside the diff builder.
import * as NodeCrypto from "node:crypto";

export const readingPathBuilder = "reading-path-v2:";

export const digest = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

export type SourceContent =
  | { readonly text: string; readonly fingerprint: string }
  | { readonly reason: "binary" | "large" | "restricted"; readonly fingerprint: string };

export interface FileChange {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: FileEntry["status"];
  readonly base: SourceContent | null;
  readonly head: SourceContent | null;
  readonly modes: string;
}

const fileName = (path: string) => path.split("/").at(-1) ?? path;

function hunkRows(hunk: StructuredPatchHunk): ReadingRow[] {
  const rows: ReadingRow[] = [];
  let old = hunk.oldStart;
  let n = hunk.newStart;
  for (const line of hunk.lines) {
    if (line.startsWith("\\")) {
      const prev = rows.at(-1);
      if (prev) rows[rows.length - 1] = { ...prev, noNewline: true };
      continue;
    }
    const code = line.slice(1);
    if (line.startsWith("+")) rows.push({ t: "add", code, n: n++ });
    else if (line.startsWith("-")) rows.push({ t: "del", code, old: old++ });
    else rows.push({ t: "ctx", code, n: n++, old: old++ });
  }
  return rows;
}

function hunkAnchor(rows: readonly ReadingRow[]) {
  const removed = rows.filter((row) => row.t === "del").map((row) => row.code);
  return digest(
    JSON.stringify(
      removed.length ? removed : rows.filter((row) => row.t === "ctx").map((row) => row.code),
    ),
  );
}

function diffRev(rows: readonly ReadingRow[]) {
  return digest(
    JSON.stringify(
      rows
        .filter((row) => row.t !== "ctx")
        .map(({ t, code, noNewline }) => [t, code, noNewline ?? false]),
    ),
  );
}

export function buildVersion(changes: readonly FileChange[], sha: string, baseSha: string) {
  const files: FileEntry[] = [];
  const nodes: Record<string, ReviewNode> = {};
  const outside: Array<ReadingVersion["outside"][number]> = [];
  const headFiles: Record<string, string> = Object.create(null);
  for (const change of changes) {
    const { path, oldPath, base, head, status } = change;
    const nodeIds: string[] = [];
    const headText = head && "text" in head ? head.text : "";
    const baseText = base && "text" in base ? base.text : "";
    const unrenderable = base && "reason" in base ? base : head && "reason" in head ? head : null;
    let why: OutsideReason = unrenderable?.reason ?? "metadata";
    const patch = unrenderable
      ? undefined
      : structuredPatch(oldPath ?? path, path, baseText, headText, "", "", {
          context: 3,
          timeout: 1_500,
        });
    if (!unrenderable && !patch) why = "large";
    let add = 0;
    let del = 0;
    const anchors = new Map<string, number>();
    for (const hunk of patch?.hunks ?? []) {
      const rows = hunkRows(hunk);
      const anchor = hunkAnchor(rows);
      const ordinal = anchors.get(anchor) ?? 0;
      anchors.set(anchor, ordinal + 1);
      const id = digest(JSON.stringify([path, anchor, ordinal]));
      const added = rows.filter((row) => row.t === "add");
      const deleted = rows.filter((row) => row.t === "del");
      add += added.length;
      del += deleted.length;
      const headSide = added.length > 0;
      const changed = headSide ? added : deleted;
      const first = changed[0];
      const last = changed.at(-1);
      const line = first?.n ?? first?.old ?? 1;
      nodes[id] = {
        label: `${fileName(path)}:${line}`,
        path,
        side: headSide ? "head" : "base",
        line,
        end: last?.n ?? last?.old ?? line,
        change: status === "added" ? "added" : "modified",
        rows,
        rev: diffRev(rows),
      };
      nodeIds.push(id);
      outside.push({ id, path, why: "no-symbol" });
    }
    if (!nodeIds.length) {
      const id = digest(JSON.stringify([path, "file"]));
      nodes[id] = {
        label: fileName(path),
        path,
        side: head ? "head" : "base",
        line: 1,
        end: 1,
        change: status === "added" ? "added" : "modified",
        rows: [],
        rev: digest(JSON.stringify([base?.fingerprint, head?.fingerprint, oldPath, change.modes])),
      };
      nodeIds.push(id);
      outside.push({ id, path, why });
    }
    if (patch) headFiles[path] = headText;
    files.push({ path, ...(oldPath === undefined ? {} : { oldPath }), status, add, del, nodeIds });
  }
  return {
    version: { sha, baseSha, files, nodes, slices: [], outside } satisfies ReadingVersion,
    headFiles,
  };
}

export const sourceLines = (content: string) =>
  content.split("\n").filter((line, index, lines) => index !== lines.length - 1 || line !== "");

export function fileRows(content: string, version: ReadingVersion, file: FileEntry): ReadingRow[] {
  const rows: ReadingRow[] = [];
  const lines = sourceLines(content);
  let n = 1;
  let old = 1;
  function emitContext() {
    rows.push({ t: "ctx", n, old, code: lines[n - 1] ?? "" });
    n++;
    old++;
  }
  for (const id of file.nodeIds) {
    const focus = version.nodes[id]?.rows ?? [];
    const first = focus[0];
    if (!first) continue;
    while (n <= lines.length && (first.old === undefined ? n < (first.n ?? n) : old < first.old)) {
      emitContext();
    }
    for (const row of focus) {
      rows.push(row);
      if (row.n !== undefined) n = row.n + 1;
      if (row.old !== undefined) old = row.old + 1;
    }
  }
  while (n <= lines.length) emitContext();
  return rows;
}
