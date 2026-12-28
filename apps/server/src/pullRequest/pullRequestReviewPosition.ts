import type { PullRequestReviewPosition } from "@t3tools/contracts/pullRequest";

import { HUNK_HEADER, headerPath } from "./pullRequestReviewGuideNormalize.ts";

/** `new` numbers a line in the PR's head, `old` in its base. */
export type ReviewLineSide = "new" | "old";

export interface ReviewPatchPosition {
  readonly position: PullRequestReviewPosition;
  /** The file's path in the base, present only when the patch renames it. */
  readonly oldPath?: string;
}

interface ReviewTarget {
  readonly path: string;
  readonly line: number;
  readonly startLine?: number | undefined;
  readonly side?: ReviewLineSide | undefined;
}

type Lines = Map<number, ReviewPatchPosition | null>;

/** Walks a patch once and finds where every requested line sits, or null when it does not show it. */
export function reviewPositionsInPatch(patch: string, targets: ReadonlyArray<ReviewTarget>) {
  const files = new Map<string, Record<ReviewLineSide, Lines>>();
  for (const target of targets) {
    let file = files.get(target.path);
    if (file === undefined) {
      file = { old: new Map(), new: new Map() };
      files.set(target.path, file);
    }
    const lines = file[target.side ?? "new"];
    lines.set(target.line, null);
    if (target.startLine !== undefined) lines.set(target.startLine, null);
  }

  let oldPath: string | null = null;
  let renamedFrom: string | undefined;
  let file: Record<ReviewLineSide, Lines> | undefined;
  let inHunks = false;
  let oldLine = 0;
  let newLine = 0;
  const fill = (lines: Lines, line: number, position: PullRequestReviewPosition) => {
    if (lines.has(line) && lines.get(line) === null) {
      lines.set(
        line,
        renamedFrom === undefined ? { position } : { position, oldPath: renamedFrom },
      );
    }
  };
  for (let start = 0, end = 0; start < patch.length; start = end + 1) {
    const newline = patch.indexOf("\n", start);
    end = newline === -1 ? patch.length : newline;
    const text = patch.slice(start, newline !== -1 && patch[end - 1] === "\r" ? end - 1 : end);
    if (text.startsWith("diff --git ")) {
      oldPath = null;
      renamedFrom = undefined;
      file = undefined;
      inHunks = false;
    } else if (!inHunks && text.startsWith("--- ")) {
      oldPath = headerPath(text, "a/");
    } else if (!inHunks && text.startsWith("+++ ")) {
      const path = headerPath(text, "b/") ?? oldPath;
      file = path === null ? undefined : files.get(path);
      renamedFrom =
        file !== undefined && oldPath !== null && oldPath !== path ? oldPath : undefined;
    } else if (text.startsWith("@@")) {
      // Every file's hunks count, so another file's `+++ ` source line is never a header.
      const header = HUNK_HEADER.exec(text);
      if (header === null) continue;
      inHunks = true;
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
    } else if (file !== undefined && inHunks) {
      if (text.startsWith("+")) {
        fill(file.new, newLine, { kind: "added", newLine });
        newLine += 1;
      } else if (text.startsWith("-")) {
        fill(file.old, oldLine, { kind: "deleted", oldLine });
        oldLine += 1;
      } else if (text.startsWith(" ")) {
        fill(file.new, newLine, { kind: "context", oldLine, newLine, side: "right" });
        fill(file.old, oldLine, { kind: "context", oldLine, newLine, side: "left" });
        oldLine += 1;
        newLine += 1;
      }
    }
  }
  return (path: string, line: number, side: ReviewLineSide) =>
    files.get(path)?.[side].get(line) ?? null;
}
