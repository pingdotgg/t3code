import { isShadowRootOfAnyWindow } from "~/lib/ownerWindow";

export function getDiffHeaderFileKey(header: Element) {
  const root = header.getRootNode();
  // Pierre renders the prefix through a slot; its React controls live on the shadow host.
  return isShadowRootOfAnyWindow(root)
    ? (root.host.querySelector("[data-diff-file-key]")?.getAttribute("data-diff-file-key") ?? null)
    : null;
}
