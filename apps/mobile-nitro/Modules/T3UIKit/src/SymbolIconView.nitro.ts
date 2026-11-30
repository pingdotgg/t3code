import { Android, iOS } from "nitro-core";
import type { View } from "react-nitro-renderer/hybrids";

export * from "#nitro/SymbolIconView";

/** Hardware-tinted SF Symbol rendered in one UIImageView without an offscreen MaskedView pass. */
@iOS({ language: "swift", implementation: { className: "HybridSymbolIconView" } })
@Android({ language: "kotlin", implementation: { className: "HybridSymbolIconView" } })
export declare class SymbolIconView extends View {
  public constructor();
  name: string;
  size: number;
  color: string;
}
