import type { ComponentType } from "react";

/**
 * Caches a synchronous lazy screen loader so React Navigation receives a stable component
 * reference across renders without evaluating the screen module before first mount.
 */
export function lazyScreen<P extends object = object>(
  load: () => ComponentType<P>,
): () => ComponentType<P> {
  let cached: ComponentType<P> | undefined;
  return () => (cached ??= load());
}
