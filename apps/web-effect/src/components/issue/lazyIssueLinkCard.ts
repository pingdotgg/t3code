import * as Component from "effect/ui/Component";

// The hover card's Query services load with the first issue link rested on.
export const LazyIssueLinkCard = Component.lazy("IssueLinkCard", () =>
  import("./IssueLinkCard.ts").then((module) => module.IssueLinkCard),
);
