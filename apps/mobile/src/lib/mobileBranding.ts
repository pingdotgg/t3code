export const MOBILE_APP_BRAND_NAME = "mncode";
export const MOBILE_AUTH_CLIENT_LABEL = "mncode Mobile";

export type MobileStageLabel = "Beta" | "Dev" | "Nightly";

export function resolveMobileStageLabel(appVariant: unknown): MobileStageLabel {
  if (appVariant === "development") return "Dev";
  if (appVariant === "preview") return "Nightly";
  return "Beta";
}
