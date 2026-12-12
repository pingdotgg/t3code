import { Component } from "effect/ui";

// The card's shell, config and favicon readers load with the first thread chip rested on.
export const LazyThreadChipCard = Component.lazy("ThreadChipCard", () =>
  import("./ThreadChipCard.ts").then((module) => module.ThreadChipCard),
);
