// This fork runs beside the official T3 Code install on one machine, so every name the two
// would otherwise share (home, app identity, URL scheme, service, CLI, port, releases) lives here.
export const INSTALL_IDENTITY = {
  productName: "TruCode",
  homeDirName: ".trucode",
  cliBinName: "trucode",
  appId: "com.trulyfree.trucode",
  urlScheme: "trucode",
  devUrlScheme: "trucode-dev",
  userDataDirName: "trucode",
  devUserDataDirName: "trucode-dev",
  serviceName: "trucode",
  launchdLabel: "com.trulyfree.trucode.service",
  defaultPort: 4773,
  releaseRepository: "Truly-Free-Inc/t3code",
  /**
   * The phone app ships to the stores as TruHub. Store IDs are permanent, so it got the platform
   * name before its first upload. Desktop, CLI and server keep the TruCode names above until their
   * rename ships with a migration for app IDs and data folders.
   */
  mobileProductName: "TruHub",
  mobileAppId: "com.trulyfree.truhub",
  /** TruCode isn't on npm, so servers update with the app from releaseRepository, never npm's `t3`. */
  npmPackage: null as string | null,
  /** Telemetry needs T3CODE_TELEMETRY_KEY, which TruCode builds don't ship, so its notices stay hidden. */
  collectsUsageData: false,
} as const;

const UPSTREAM_PRODUCT_NAME = "T3 Code";

/** Upstream's copy names T3 Code; builds and the desktop's message resolver swap in this fork's name. */
export function brandText(text: string): string {
  return text.replaceAll(UPSTREAM_PRODUCT_NAME, INSTALL_IDENTITY.productName);
}
