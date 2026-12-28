function resolveRegionalLocale(systemLocale: string | null | undefined): string | undefined {
  const tag = systemLocale?.trim();
  if (!tag) return undefined;

  try {
    // Reject structurally invalid tags; let ICU fall back for valid tags it lacks data for.
    Intl.DateTimeFormat.supportedLocalesOf([tag]);
    return tag;
  } catch {
    return undefined;
  }
}

let regionalLocale: { readonly tag: string | undefined } | undefined;

/**
 * The desktop's region and clock, or `undefined` in a browser, where the host locale has them.
 * Read on first use: the bridge call blocks on the main process, so startup must not wait for it.
 */
export function getRegionalLocale(): string | undefined {
  regionalLocale ??= {
    tag: resolveRegionalLocale(
      typeof window === "undefined" ? null : window.desktopBridge?.getSystemLocale?.(),
    ),
  };
  return regionalLocale.tag;
}
