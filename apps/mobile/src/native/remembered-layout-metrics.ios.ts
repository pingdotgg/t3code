import { requireOptionalNativeModule } from "expo";
import { Dimensions } from "react-native";
import { initialWindowMetrics } from "react-native-safe-area-context";

import type { NativeLayoutMetrics } from "../lib/reserved-regions";

const native = requireOptionalNativeModule<{
  rememberedLayoutMetrics?(): string | null;
  rememberLayoutMetrics?(json: string): void;
}>("T3NativeControls");

/** UIKit lays the app out differently per window size, text size, and system bars. */
function currentWindow(): string {
  const { width, height, fontScale } = Dimensions.get("window");
  return JSON.stringify([width, height, fontScale, initialWindowMetrics?.insets]);
}

interface StoredMetrics {
  readonly window: string;
  readonly byArea: Readonly<Record<string, NativeLayoutMetrics>>;
}

let stored: StoredMetrics | null | undefined;

function readStored(): StoredMetrics | null {
  if (stored === undefined) {
    const json = native?.rememberedLayoutMetrics?.();
    stored = json ? (JSON.parse(json) as StoredMetrics) : null;
  }
  return stored?.window === currentWindow() ? stored : null;
}

/**
 * What an area measured last in a window like this one. UIKit reports bars and safe areas only
 * after the first layout; without these the first rows start under the bar and then jump.
 */
export function rememberedLayoutMetrics(area: string): NativeLayoutMetrics | null {
  return readStored()?.byArea[area] ?? null;
}

export function rememberLayoutMetrics(area: string, metrics: NativeLayoutMetrics): void {
  const current = readStored();
  if (JSON.stringify(current?.byArea[area]) === JSON.stringify(metrics)) return;
  stored = { window: currentWindow(), byArea: { ...current?.byArea, [area]: metrics } };
  native?.rememberLayoutMetrics?.(JSON.stringify(stored));
}
