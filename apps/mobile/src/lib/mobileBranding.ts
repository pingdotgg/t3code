export type MobileStageLabel = "Dev";

/** Only development builds get a stage badge; the preview variant is the D3 Code app. */
export function resolveMobileStageLabel(appVariant: unknown): MobileStageLabel | null {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel names
  if (appVariant === "development") return "Dev";
  return null;
}
