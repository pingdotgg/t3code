import type { NativeLayoutMetrics } from "../lib/reserved-regions";

export function rememberedLayoutMetrics(_area: string): NativeLayoutMetrics | null {
  return null;
}

export function rememberLayoutMetrics(_area: string, _metrics: NativeLayoutMetrics): void {}
