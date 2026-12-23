/** Search portaled layers only; shortcut checks must not scan the growing pane tree. */
export function findInOpenLayers(
  selector: string,
  doc: Document | null = typeof document === "undefined" ? null : document,
): Element | null {
  if (!doc) return null;
  for (const layer of doc.body.children) {
    if (layer.id === "root") continue;
    if (layer.matches(selector)) return layer;
    const match = layer.querySelector(selector);
    if (match) return match;
  }
  return null;
}

/** Whether `selector` matches in a portaled layer (see `findInOpenLayers`). */
export function openLayerMatches(selector: string, doc?: Document | null): boolean {
  return findInOpenLayers(selector, doc) !== null;
}

export function isInOpenLayer(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("body > :not(#root)") !== null;
}
