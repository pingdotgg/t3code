import type { RefereeModeKind } from "@t3tools/contracts";
import { useGT } from "gt-react";

export function useRefereeModeLabel(): (mode: {
  readonly name: string;
  readonly kind: RefereeModeKind;
}) => string {
  const gt = useGT();
  return ({ name, kind }) => {
    switch (kind) {
      case "desk":
        return gt("At the desk", { $context: "referee mode" });
      case "game":
        return gt("Gaming", { $context: "referee mode" });
      case "no-new-jobs":
        return gt("No new jobs", { $context: "referee mode" });
      case "full":
        return gt("Full machine", { $context: "referee mode" });
      case "other":
        return gt("Mode {name}", { name, $context: "referee mode" });
    }
  };
}
