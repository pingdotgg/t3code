import type { NativeLayoutMetrics } from "../lib/reserved-regions";

// Only an iPhone has to wait to learn whether it has a hinge.
export const knownWithoutHinge = () => false;

export function receiveLayoutMetrics(_metrics: NativeLayoutMetrics, draw: () => void): void {
  draw();
}
