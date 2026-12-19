import { Component } from "effect/ui";

// The hover card's Query services load with the first pull request link or chip rested on.
export const LazyPullRequestLinkCard = Component.lazy("PullRequestLinkCard", () =>
  import("./PullRequestLinkCard.ts").then((module) => module.PullRequestLinkCard),
);
