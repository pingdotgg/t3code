import { msg } from "gt-react-native";

const DEV = msg("Dev", { $context: "app release stage badge" });
const NIGHTLY = msg("Nightly", { $context: "app release stage badge" });

/** Production builds carry no stage badge; only internal builds name themselves. */
export function resolveMobileStageLabel(appVariant: unknown): string | null {
  if (appVariant === "development") return DEV;
  if (appVariant === "preview") return NIGHTLY;
  return null;
}
