import { msg, type Msg } from "gt-react-native";

const DEV = msg({ context: "app release stage badge" })`Dev`;
const NIGHTLY = msg({ context: "app release stage badge" })`Nightly`;

/** Production builds carry no stage badge; only internal builds name themselves. */
export function resolveMobileStageLabel(appVariant: unknown): string | Msg | null {
  if (appVariant === "development") return DEV;
  if (appVariant === "preview") return NIGHTLY;
  return null;
}
