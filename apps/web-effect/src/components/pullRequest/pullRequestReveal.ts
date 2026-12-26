import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import {
  parsePullRequestAnchor,
  pullRequestAnchorMatchesUrl,
  pullRequestDiffPathMatches,
  resolvePullRequestReviewAnchor,
  type PullRequestAnchor,
} from "@t3tools/shared/pullRequestAnchor";
import type { PullRequestComment, PullRequestReviewThread } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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
