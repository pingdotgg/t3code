import { resolveThreadReferenceCopyTarget } from "@t3tools/client-runtime/thread-reference";
import {
  isProductKeybindingCommandShown,
  isProductRightPanelSurfaceShown,
  isProductSettingsSearchItemShown,
  type ProductFlag,
  type ProductSurface,
  type ProductSurfaceVariant,
} from "@t3tools/shared/productFlags";

import { WEB_PRODUCT } from "./productEntry";

/*
 * Hooks for upstream UI behind a product flag (`@t3tools/shared/productFlags`).
 * Upstream state modules import these, so they read the product lazily, never
 * at module load.
 */

export function isProductFeatureShown(flag: ProductFlag): boolean {
  return WEB_PRODUCT.flags[flag];
}

/**
 * What "Copy Thread Link" copies. A build that hides pull requests ignores the PR links agents
 * still attach to threads, so it always copies the thread and never says "PR".
 */
export function resolveProductThreadReferenceCopyTarget(
  input: Parameters<typeof resolveThreadReferenceCopyTarget>[0],
): ReturnType<typeof resolveThreadReferenceCopyTarget> {
  if (WEB_PRODUCT.flags.pullRequests) return resolveThreadReferenceCopyTarget(input);
  const {
    openPanelPullRequestUrl: _panel,
    pullRequests: _links,
    linkedPullRequestUrl: _linked,
    ...thread
  } = input;
  return resolveThreadReferenceCopyTarget(thread);
}

/**
 * Where `terminal.new`, `terminal.split*` and `terminal.close` act, whatever
 * the shortcut's `when` says: a focused right-panel terminal, else the drawer,
 * and without the drawer the right panel, so a shortcut never opens a hidden
 * drawer. null when neither terminal is shown.
 */
export function terminalCommandTarget(
  focusOwner: "drawer" | "right-panel" | null,
): "drawer" | "right-panel" | null {
  const { terminal, terminalSurface } = WEB_PRODUCT.flags;
  if (focusOwner === "right-panel" && terminalSurface) return "right-panel";
  if (terminal) return "drawer";
  return terminalSurface ? "right-panel" : null;
}

/** Whether a Settings page belongs to a feature this build shows; a hidden one leaves the nav. */
export function isSettingsPathShown(path: string): boolean {
  return path !== "/settings/devices" || WEB_PRODUCT.flags.devices;
}

/** Which version of a replaceable UI surface this build shows. */
export function productSurface(surface: ProductSurface): ProductSurfaceVariant {
  return WEB_PRODUCT.surfaces[surface];
}

/** Drops the keybindings of hidden features, so their shortcuts, labels and settings rows go too. */
export function withoutHiddenProductKeybindings<
  Bindings extends ReadonlyArray<{ readonly command: string }>,
>(bindings: Bindings): Bindings {
  const flags = WEB_PRODUCT.flags;
  return bindings.filter((binding) =>
    isProductKeybindingCommandShown(flags, binding.command),
  ) as unknown as Bindings;
}

export function isProductKeybindingShown(command: string): boolean {
  return isProductKeybindingCommandShown(WEB_PRODUCT.flags, command);
}

// Settings rows that only one version of a surface has.
const SURFACE_SETTINGS_SEARCH_IDS: Partial<
  Record<string, readonly [ProductSurface, ProductSurfaceVariant]>
> = {
  "thread-list": ["sidebarThreadRow", "cue"],
};

export function isProductSettingsSearchItemVisible(item: { readonly id: string }): boolean {
  const owner = SURFACE_SETTINGS_SEARCH_IDS[item.id];
  if (owner && WEB_PRODUCT.surfaces[owner[0]] !== owner[1]) return false;
  // The Issues switch exists only where the `issues` flag leaves Issues opt-in.
  if (item.id === "issues-page" && WEB_PRODUCT.flags.issues) return false;
  return isProductSettingsSearchItemShown(WEB_PRODUCT.flags, item.id);
}

/** Right-panel launcher entries without the hidden features' surfaces. */
export function withoutHiddenProductSurfaces<Action extends { readonly label: string }>(
  actions: ReadonlyArray<Action>,
): ReadonlyArray<Action> {
  const flags = WEB_PRODUCT.flags;
  return actions.filter((action) => isProductRightPanelSurfaceShown(flags, action.label));
}
