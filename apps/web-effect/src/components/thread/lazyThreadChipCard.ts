import * as Component from "effect/ui/Component";

// The card's shell, config and favicon readers load with the first thread chip rested on.
export const LazyThreadChipCard = Component.lazy("ThreadChipCard", () =>
  import("./ThreadChipCard.ts").then((module) => module.ThreadChipCard),
);
