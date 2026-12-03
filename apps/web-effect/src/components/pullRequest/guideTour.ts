import { type DiffRow, excerptRows, rowsToPatch } from "@t3tools/client-runtime/review-guide-tour";
import type { PullRequestReviewGuideExcerpt } from "@t3tools/contracts";

import type { PatchFile } from "../../domain/patch.ts";

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

/**
 * A file's unified patch as client-runtime's review-guide rows (`fileDiffRows` reads them from
 * Pierre's parse; the guide here reads the patch text it already has).
 */
export function patchRows(diffStr: string): ReadonlyArray<DiffRow> {
  const rows: Array<DiffRow> = [];
  let hunk = -1;
  let oldAt = 0;
  let newAt = 0;
  for (const line of diffStr.split("\n")) {
    const header = HUNK.exec(line);
    if (header !== null) {
      hunk += 1;
      oldAt = Number(header[1]);
      newAt = Number(header[2]);
      continue;
    }
    if (hunk < 0 || line.startsWith("\\")) continue;
    const text = `${line.slice(1)}\n`;
    if (line.startsWith("+")) {
      rows.push({ kind: "addition", oldLine: null, newLine: newAt, oldAt, newAt, text, hunk });
      newAt += 1;
    } else if (line.startsWith("-")) {
      rows.push({ kind: "deletion", oldLine: oldAt, newLine: null, oldAt, newAt, text, hunk });
      oldAt += 1;
    } else if (line.startsWith(" ")) {
      rows.push({ kind: "context", oldLine: oldAt, newLine: newAt, oldAt, newAt, text, hunk });
      oldAt += 1;
      newAt += 1;
    }
  }
  return rows;
}

/** The patch of the lines an excerpt points at, as apps/web's GuideExcerpt draws them. */
export function excerptPatch(file: PatchFile, excerpt: PullRequestReviewGuideExcerpt): string {
  return rowsToPatch(
    file.path,
    file.previousPath ?? file.path,
    excerptRows(patchRows(file.diffStr), excerpt),
  );
}
