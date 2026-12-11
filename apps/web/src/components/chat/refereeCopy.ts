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
        return gt({ context: "referee mode" })`At the desk`;
      case "game":
        return gt({ context: "referee mode" })`Gaming`;
      case "no-new-jobs":
        return gt({ context: "referee mode" })`No new jobs`;
      case "full":
        return gt({ context: "referee mode" })`Full machine`;
      case "other":
        return gt({ context: "referee mode" })`Mode ${{ name }}`;
    }
  };
}
