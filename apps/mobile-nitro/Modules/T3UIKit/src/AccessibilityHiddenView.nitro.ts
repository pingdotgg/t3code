import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/AccessibilityHiddenView";

/** Draws its children but hides them from VoiceOver and TalkBack. */
@iOS({ language: "swift", implementation: { className: "HybridAccessibilityHiddenView" } })
@Android({ language: "kotlin", implementation: { className: "HybridAccessibilityHiddenView" } })
export declare class AccessibilityHiddenView extends View {
  public constructor();
}
