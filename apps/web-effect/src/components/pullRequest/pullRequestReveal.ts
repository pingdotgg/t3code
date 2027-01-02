import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import {
  parsePullRequestAnchor,
  pullRequestAnchorMatchesUrl,
  pullRequestDiffPathMatches,
  resolvePullRequestAnchorRange,
  resolvePullRequestReviewAnchor,
  type PullRequestAnchor,
} from "@t3tools/shared/pullRequestAnchor";
import { reviewThreadDiffFocus } from "@t3tools/client-runtime/review-guide-tour";
import type { PullRequestComment, PullRequestReviewThread } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { CodeTopLine } from "./codeViewTop.ts";
import type { DetailTab } from "./pullRequestRef.ts";

/** apps/web's linkedTab: the tab a link into a pull request opens, or null for none. */
export function linkedTab(anchor: PullRequestAnchor | null): DetailTab | null {
  switch (anchor?.kind) {
    case "code":
    case "diff":
      return "code";
    case "commits":
    case "timeline":
      return "timeline";
    case "checks":
    case "summary":
      return "summary";
    case "artifacts":
      return "artifacts";
    default:
      return null;
  }
}

/** Whether a link names a tab only, so it is shown once that tab is. */
export const revealsTabOnly = (url: string) => {
  const kind = parsePullRequestAnchor(url)?.kind;
  return kind === undefined || kind === "code" || kind === "commits" || kind === "artifacts";
};

/** The comment anchor a Timeline link names, a bare review resolved to its first line comment. */
export function timelineRevealAnchor(
  url: string,
  comments: ReadonlyArray<PullRequestComment>,
  reviewThreads: ReadonlyArray<PullRequestReviewThread>,
): string | null {
  const anchor = parsePullRequestAnchor(url);
  return anchor?.kind === "timeline"
    ? resolvePullRequestReviewAnchor(anchor.anchor, comments, reviewThreads)
    : null;
}

export const commentMatchesAnchor = (
  anchor: string | null,
  comment: { readonly url: string | null },
) => anchor !== null && pullRequestAnchorMatchesUrl(anchor, comment.url);

/** The changed file a diff link names, by its host's path digest. */
export function revealedDiffPath(
  url: string | null | undefined,
  paths: ReadonlyArray<string>,
): string | null {
  const anchor = parsePullRequestAnchor(url);
  if (anchor?.kind !== "diff") return null;
  return paths.find((path) => pullRequestDiffPathMatches(anchor.digest, path)) ?? null;
}

// apps/web's isRemovedLine: whether the patch removes `oldLine`.
const removesLine = (patch: string, oldLine: number) => {
  let next: number | null = null;
  for (const text of patch.split("\n")) {
    const hunk = /^@@ -(\d+)/.exec(text);
    if (hunk) next = Number(hunk[1]);
    else if (next === null || text.startsWith("+") || text.startsWith("\\")) continue;
    else if (text.startsWith("-") && next === oldLine) return true;
    else next++;
  }
  return false;
};

/** The first line a diff link's range names in its file, with that file's patch. */
export function revealedDiffLine(
  url: string | null | undefined,
  patch: string,
): CodeTopLine | null {
  const anchor = parsePullRequestAnchor(url);
  if (anchor?.kind !== "diff" || anchor.range === null) return null;
  const range = resolvePullRequestAnchorRange(anchor.range, (line) => removesLine(patch, line));
  return { lineNumber: range.start, side: range.side === "left" ? "deletions" : "additions" };
}

/** The line range a diff link names in its file, as apps/web's Code tab selects it. */
export function revealedDiffRange(url: string | null | undefined, patch: string) {
  const anchor = parsePullRequestAnchor(url);
  if (anchor?.kind !== "diff" || anchor.range === null) return null;
  const range = resolvePullRequestAnchorRange(anchor.range, (line) => removesLine(patch, line));
  const side = (value: "left" | "right") => (value === "left" ? "deletions" : "additions");
  return {
    start: range.start,
    end: range.end,
    side: side(range.side),
    endSide: side(range.endSide),
  } as const;
}

/** apps/web's reviewThreadDiffFocus as the Code tab's line: none for an outdated thread. */
export function reviewThreadLine(
  thread: Pick<PullRequestReviewThread, "line" | "side" | "isOutdated">,
): CodeTopLine | undefined {
  const focus = reviewThreadDiffFocus(thread);
  return (
    focus && {
      lineNumber: focus.start,
      side: focus.side === "old" ? "deletions" : "additions",
    }
  );
}

/** The Summary section a link names: its checks, or its description and a heading in it. */
export function summaryRevealSection(url: string): "checks" | "description" | null {
  const anchor = parsePullRequestAnchor(url);
  return anchor?.kind === "checks" ? "checks" : anchor?.kind === "summary" ? "description" : null;
}

/**
 * apps/web scrolls a linked item into view once it renders: here the item mounts when it is
 * drawn, and a heading named by `heading` is looked up inside it.
 */
export const RevealLinked = Mount.make(
  "RevealPullRequestLink",
  { args: { seq: Schema.Number, heading: Schema.NullOr(Schema.String) } },
  (node: HTMLElement, { heading }) =>
    Effect.sync(() => {
      const target =
        heading === null || heading === "top" || /^issue-\d+$/.test(heading)
          ? node
          : (Array.from(node.querySelectorAll<HTMLElement>("[id]")).find(
              (element) => element.id === heading || element.id === `user-content-${heading}`,
            ) ?? node);
      target.scrollIntoView({ block: "start" });
      return Component.noop;
    }),
);
