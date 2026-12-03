import Constants from "expo-constants";

/** The upstream version still used in metadata sent to hosts and integrations. */
export function kinMobileReleaseVersion(): string | undefined {
  const release: unknown = Constants.expoConfig?.extra?.t3codeReleaseVersion;
  return typeof release === "string" ? release : Constants.expoConfig?.version;
}
