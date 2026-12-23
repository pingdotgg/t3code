import { AccessibilityHiddenView } from "app-t3uikit";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    AccessibilityHiddenView: { view: AccessibilityHiddenView; props: SharedViewProps };
  }
}

/** Draws its children without screen readers reading them, for a copy of text beside it. */
export const AccessibilityHidden = registerView(
  "AccessibilityHiddenView",
  () => new AccessibilityHiddenView(),
  viewPropsSetters,
);
