import { Component } from "effect/ui";

// The hover card's Query services load with the first issue link rested on.
export const LazyIssueLinkCard = Component.lazy("IssueLinkCard", () =>
  import("./IssueLinkCard.ts").then((module) => module.IssueLinkCard),
);
