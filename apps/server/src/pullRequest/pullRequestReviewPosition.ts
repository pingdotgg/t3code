import { patchCoordinates } from "@mattbusel/throng-review/coordinates";
import type { PullRequestReviewPosition } from "@t3tools/contracts";

import { headerPath } from "./pullRequestReviewGuideNormalize.ts";

/** `new` numbers a line in the PR's head, `old` in its base. */
export type ReviewLineSide = "new" | "old";

export interface ReviewPatchPosition {
  readonly position: PullRequestReviewPosition;
  /** Base path when the file was renamed; omitted otherwise. */
  readonly oldPath?: string;
}

interface ReviewTarget {
  readonly path: string;
  readonly line: number;
  readonly startLine?: number | undefined;
  readonly side?: ReviewLineSide | undefined;
}

/** Walk a page once and retain only the requested endpoints, not the whole diff. */
export function reviewPositionsInPatch(patch: string, comments: ReadonlyArray<ReviewTarget>) {
  type Lines = Map<number, ReviewPatchPosition | null>;
  const targets = new Map<string, { old: Lines; new: Lines }>();
  for (const comment of comments) {
    let file = targets.get(comment.path);
    if (!file) {
      file = { old: new Map(), new: new Map() };
      targets.set(comment.path, file);
    }
    const lines = file[comment.side ?? "new"];
    lines.set(comment.line, null);
    if (comment.startLine !== undefined) lines.set(comment.startLine, null);
  }

  for (const section of patch.split(/^diff --git /m)) {
    // Read only the first header pair. Source lines starting with -- or ++ can look like headers.
    const headers = /^(--- [^\r\n]*)\r?\n(\+\+\+ [^\r\n]*)/m.exec(section);
    if (!headers?.[1] || !headers[2]) continue;
    const oldPath = headerPath(headers[1], "a/");
    const path = headerPath(headers[2], "b/") ?? oldPath;
    if (path === null) continue;
    const file = targets.get(path);
    if (!file) continue;
    const located = (position: PullRequestReviewPosition): ReviewPatchPosition =>
      oldPath !== null && oldPath !== path ? { position, oldPath } : { position };
    for (const row of patchCoordinates(section)) {
      const { oldLine, newLine } = row;
      if (oldLine !== null && file.old.get(oldLine) === null) {
        file.old.set(
          oldLine,
          located(
            newLine === null
              ? { kind: "deleted", oldLine }
              : { kind: "context", oldLine, newLine, side: "left" },
          ),
        );
      }
      if (newLine !== null && file.new.get(newLine) === null) {
        file.new.set(
          newLine,
          located(
            oldLine === null
              ? { kind: "added", newLine }
              : { kind: "context", oldLine, newLine, side: "right" },
          ),
        );
      }
    }
  }
  return (path: string, line: number, side: ReviewLineSide) =>
    targets.get(path)?.[side].get(line) ?? null;
}
