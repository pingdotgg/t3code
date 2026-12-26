import { isElementOfAnyWindow, isShadowRootOfAnyWindow } from "~/lib/ownerWindow";

export function getDiffHeaderClickAction(event: MouseEvent) {
  const path = event.composedPath().filter(isElementOfAnyWindow);
  // Controls own their actions; handling the chevron here too would toggle twice.
  if (path.some((node) => node.matches("button, a"))) return null;
  const filePath = getDiffHeaderTitle(event);
  if (filePath) return { type: "open" as const, filePath };

  const header = path.find((node) => node.hasAttribute("data-diffs-header"));
  const fileKey = header ? getDiffHeaderFileKey(header) : null;
  return fileKey ? { type: "toggle" as const, fileKey } : null;
}

/** The file name under the pointer, or nothing when the event is elsewhere in the diff. */
export function getDiffHeaderTitle(event: MouseEvent) {
  return event
    .composedPath()
    .filter(isElementOfAnyWindow)
    .find((node) => node.hasAttribute("data-title"))?.textContent;
}

export function getDiffHeaderFileKey(header: Element) {
  const root = header.getRootNode();
  // Pierre renders the prefix through a slot; its React controls live on the shadow host.
  return isShadowRootOfAnyWindow(root)
    ? (root.host.querySelector("[data-diff-file-key]")?.getAttribute("data-diff-file-key") ?? null)
    : null;
}
