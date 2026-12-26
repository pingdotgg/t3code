import * as Component from "effect/ui/Component";

// The hover card's Query services load with the first pull request link or chip rested on.
export const LazyPullRequestLinkCard = Component.lazy("PullRequestLinkCard", () =>
  import("./PullRequestLinkCard.ts").then((module) => module.PullRequestLinkCard),
);
