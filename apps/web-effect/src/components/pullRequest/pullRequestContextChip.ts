import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { PullRequestContextMetadata } from "@t3tools/contracts/composerContext";
import { msg, select, type M } from "gt-i18n";
import {
  GitMerge,
  GitPullRequestArrow,
  GitPullRequestClosed,
  GitPullRequestDraft,
  type IconNode,
} from "lucide";

type DisplayState = "open" | "draft" | "merged" | "closed";

const displayState = (pullRequest: PullRequestContextMetadata): DisplayState =>
  pullRequest.state === "open" && pullRequest.isDraft ? "draft" : pullRequest.state;

/** apps/web's PULL_REQUEST_CHIP_KINDS: a pull request chip's accent follows its state. */
export const pullRequestChipKind = (pullRequest: PullRequestContextMetadata) =>
  ({ open: "pr-open", draft: "pr-draft", merged: "pr-merged", closed: "pr-closed" } as const)[
    displayState(pullRequest)
  ];

/** apps/web's PULL_REQUEST_STATE_PRESENTATION icons, by chip kind, for drawn chips. */
export const PULL_REQUEST_CHIP_ICONS: Readonly<Record<string, IconNode>> = {
  "pr-open": GitPullRequestArrow,
  "pr-draft": GitPullRequestDraft,
  "pr-merged": GitMerge,
  "pr-closed": GitPullRequestClosed,
};

/** apps/web's pullRequestContextKindLabel: "Merged pull request", in the host's word. */
export function pullRequestContextKindLabel(pullRequest: PullRequestContextMetadata, m: M) {
  // A context chip carries the change request's URL alone, so the URL names its host.
  const singular = (
    sourceControlClients.findByChangeRequestUrl(pullRequest.url) ??
    sourceControlClients.get(undefined)
  ).changeRequest.singular;
  const term = singular === "merge request" ? "mr" : singular === "change request" ? "cr" : "other";
  switch (displayState(pullRequest)) {
    case "open":
      return m(
        msg`${select(
          { term },
          { mr: "Open merge request", cr: "Open change request", other: "Open pull request" },
        )}`,
      );
    case "draft":
      return m(
        msg`${select(
          { term },
          { mr: "Draft merge request", cr: "Draft change request", other: "Draft pull request" },
        )}`,
      );
    case "merged":
      return m(
        msg`${select(
          { term },
          {
            mr: "Merged merge request",
            cr: "Merged change request",
            other: "Merged pull request",
          },
        )}`,
      );
    case "closed":
      return m(
        msg`${select(
          { term },
          {
            mr: "Closed merge request",
            cr: "Closed change request",
            other: "Closed pull request",
          },
        )}`,
      );
  }
}

/** apps/web PullRequestChip's accessible name: "Open {kind} {label}: {title}". */
export const pullRequestChipLabel = (
  pullRequest: PullRequestContextMetadata,
  label: string,
  m: M,
) =>
  m(
    msg`Open ${{ kind: pullRequestContextKindLabel(pullRequest, m) }} ${{ label }}: ${{ title: pullRequest.title }}`,
  );
